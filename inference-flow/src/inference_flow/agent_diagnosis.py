"""Bounded, read-only LLM analysis for already-collected failure evidence.

The agent receives a local evidence file.  Its restricted runtime has no shell
and no write tools, so querying remote systems remains the deterministic
adapter's job.  The model output is a hypothesis unless it cites direct logs;
``root_cause_verified`` is never inferred merely from a confident answer.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .store import redact

AGENT_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "root_cause": {"type": ["string", "null"]},
        "root_cause_verified": {"type": "boolean"},
        "confidence": {"type": "string", "enum": ["high", "medium", "low", "unverified"]},
        "evidence_refs": {"type": "array", "items": {"type": "string"}},
        "next_checks": {"type": "array", "items": {"type": "string"}},
        "candidate_fixes": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["summary", "root_cause", "root_cause_verified", "confidence",
                 "evidence_refs", "next_checks", "candidate_fixes"],
    "additionalProperties": False,
}

PROMPT = """你是推理迁移测试的只读故障分析 Agent。请阅读当前目录中的 evidence.json，并分析这个具体 Plan Job。

硬性边界：
- 只能依据 evidence.json；不要假设存在未提供的日志、代码、服务状态或实验结果。
- 不允许执行命令、修改文件、重试 Case、重启服务、修改共享 Case/PSM、发布版本或创建任务。
- TORCH_CACHING_PRECOMPILE=0 永远不是修复、临时绕过、对照实验或验证手段；不得建议使用。
- 只有直接日志/API 证据形成完整因果链时，才可把 root_cause_verified 设为 true。平台阶段文案、相关性和版本差异都不是已验证根因。
- 区分：在线请求 dump、样本 TOS 元数据/可见性、Pilot Diff 样本阈值、Snapshot 权重转换与制品上传。不要把 ENABLE_DUMP_PRED_CONTENT 当作 Snapshot 转换失败的原因。
- 完整 package service ID 与基础 PSM 可能不同；部署查询保留完整 ID，样本查询的 source_psm 必须单独审查。
- 若现场已释放或证据不足，明确写出未知和最小下一步只读检查，不要编造最终异常栈。
- candidate_fixes 只能是待人工审核的候选，不代表已执行或已授权。

请使用中文输出，严格符合给定 JSON schema。summary 先给简短结论；evidence_refs 引用 evidence.json 中的具体字段/服务/日志片段。
"""


def _text(value: Any, limit: int = 6000) -> str:
    return str(value or "")[:limit]


def parse_agent_payload(stdout: str) -> dict[str, Any]:
    """Accept Claude structured output, a JSON result envelope, or a JSON fence."""
    payload = json.loads(stdout)
    if isinstance(payload, dict) and isinstance(payload.get("structured_output"), dict):
        return payload["structured_output"]
    if isinstance(payload, dict) and "summary" in payload:
        return payload
    result = payload.get("result") if isinstance(payload, dict) else payload
    if isinstance(result, str):
        text = result.strip()
        fence = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
        if fence:
            text = fence.group(1)
        start, end = text.find("{"), text.rfind("}")
        if start >= 0 and end > start:
            parsed = json.loads(text[start:end + 1])
            if isinstance(parsed, dict):
                return parsed
    raise ValueError("agent response did not contain a JSON diagnosis")


class ClaudeCodeAgent:
    def __init__(self, config: dict[str, Any] | None = None):
        config = config or {}
        self.enabled = bool(config.get("agent_enabled", True))
        self.executable = str(config.get("claude_bin") or shutil.which("claude") or "claude")
        self.timeout = float(config.get("agent_timeout_seconds", 900))
        self.budget = config.get("agent_max_budget_usd", 1.0)
        self.model = config.get("agent_model")
        self.effort = str(config.get("agent_effort") or "medium")

    def analyze(self, evidence: dict[str, Any], work_dir: Path) -> dict[str, Any]:
        if not self.enabled:
            return {"status": "disabled", "summary": "自动 Agent 分析未启用；仅收集了证据。",
                    "root_cause": None, "root_cause_verified": False,
                    "confidence": "unverified", "evidence_refs": [], "next_checks": [],
                    "candidate_fixes": []}
        work_dir.mkdir(parents=True, exist_ok=True)
        evidence_path = work_dir / "evidence.json"
        # The caller has already projected/redacted this object.  Redact again at
        # the boundary so a new evidence field cannot accidentally reach disk.
        safe = redact(evidence)
        evidence_path.write_text(json.dumps(safe, ensure_ascii=False, indent=2,
                                            sort_keys=True) + "\n", encoding="utf-8")
        evidence_path.chmod(0o600)
        (work_dir / "prompt.md").write_text(PROMPT, encoding="utf-8")
        command = [
            self.executable, "-p", PROMPT,
            "--bare", "--restricted", "--tools", "Read,Grep,Glob",
            "--permission-mode", "dontAsk", "--permission-prompts", "none",
            "--no-session-persistence", "--output-format", "json",
            "--json-schema", json.dumps(AGENT_SCHEMA, separators=(",", ":")),
            "--effort", self.effort,
            "--max-budget-usd", str(self.budget),
        ]
        if self.model:
            command.extend(["--model", str(self.model)])
        env = os.environ.copy()
        # Avoid project/user plugins and hooks making unexpected network or
        # tool calls.  Authentication variables remain in the child env.
        env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
        try:
            completed = subprocess.run(command, cwd=work_dir, env=env, capture_output=True,
                                       timeout=self.timeout, check=False)
        except subprocess.TimeoutExpired:
            return self._failure(f"Agent exceeded {self.timeout:.0f}s and was stopped")
        except OSError as exc:
            return self._failure(f"Agent executable unavailable: {type(exc).__name__}")
        if completed.returncode != 0:
            detail = completed.stderr.decode("utf-8", errors="replace")[-1200:]
            return self._failure(f"Agent exited {completed.returncode}: {_text(redact(detail), 800)}")
        try:
            diagnosis = parse_agent_payload(completed.stdout.decode("utf-8", errors="replace"))
        except (json.JSONDecodeError, ValueError, TypeError):
            return self._failure("Agent response was not valid structured JSON")
        confidence = diagnosis.get("confidence")
        if confidence not in {"high", "medium", "low", "unverified"}:
            confidence = "unverified"
        verified = diagnosis.get("root_cause_verified") is True
        # A claimed verification must cite concrete evidence.  Otherwise it is
        # downgraded rather than displayed as a confirmed root cause.
        refs = [str(x)[:500] for x in diagnosis.get("evidence_refs") or [] if str(x).strip()]
        if verified and not refs:
            verified = False
            confidence = "unverified"
        return {
            "status": "completed",
            "runner": "claude-code-restricted-readonly",
            "summary": _text(diagnosis.get("summary"), 4000),
            "root_cause": _text(diagnosis.get("root_cause"), 6000) or None,
            "root_cause_verified": verified,
            "confidence": confidence,
            "evidence_refs": refs[:30],
            "next_checks": [_text(x, 1000) for x in diagnosis.get("next_checks") or []][:20],
            "candidate_fixes": [_text(x, 1000) for x in diagnosis.get("candidate_fixes") or []][:20],
            "write_actions_taken": False,
            "forbidden_precompile_zero_used": False,
        }

    @staticmethod
    def _failure(message: str) -> dict[str, Any]:
        return {"status": "failed", "summary": message, "root_cause": None,
                "root_cause_verified": False, "confidence": "unverified",
                "evidence_refs": [], "next_checks": ["查看本地 Agent 错误并重试只读分析"],
                "candidate_fixes": [], "write_actions_taken": False,
                "forbidden_precompile_zero_used": False}
