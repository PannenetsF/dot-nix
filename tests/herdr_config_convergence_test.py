"""Tests for config/herdr/converge-config.py — pure text surgery, no live server."""

import importlib.util
from pathlib import Path
import unittest

REPO = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "converge_config", REPO / "config/herdr/converge-config.py"
)
converge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(converge)

TEMPLATE = (REPO / "config/herdr/config.toml").read_text()

# A converged sidebar fence as `radar configure` writes it (rows carry $group).
SIDEBAR_FENCE = (
    "# >>> herdr-radar sidebar block\n"
    "[ui.sidebar.agents]\n"
    'rows = [[{ token = "$group" }], [{ token = "$group_stale" }], [{ token = "$logo" }]]\n'
    "# <<< herdr-radar sidebar block\n"
)
TAB_BAR_FENCE = (
    "# >>> herdr-radar tab-bar block\n"
    'tab_bar_right = [{ type = "command", command = "cat tabbar.txt" }]\n'
    "# <<< herdr-radar tab-bar block\n"
)

# The drift herdr-projects configure leaves when no fence exists.
BARE_AGENTS = (
    "[ui.sidebar.agents]\n"
    'rows = [["state_icon", "agent", "state_text"]]\n\n'
)
BARE_SPACES = (
    "[ui.sidebar.spaces]\n"
    'rows = [["state_icon", "workspace"]]\n\n'
)
HAND_TAB_BAR = (
    'tab_bar_right = [{ type = "command", command = "needs-you --line" }]\n'
)


class Sanitize(unittest.TestCase):
    def test_template_is_clean(self):
        new, bare, tabbar = converge.sanitize(TEMPLATE)
        self.assertEqual(new, TEMPLATE)
        self.assertEqual((bare, tabbar), (0, 0))

    def test_removes_bare_tables(self):
        drifted = TEMPLATE + "\n" + BARE_AGENTS + BARE_SPACES + "[keys]\nfocus_pane_left = \"x\"\n"
        new, bare, _ = converge.sanitize(drifted)
        self.assertEqual(bare, 2)
        self.assertNotIn("[ui.sidebar.agents]", new)
        self.assertNotIn("[ui.sidebar.spaces]", new)
        # The following table and its body survive.
        self.assertIn("[keys]", new)
        self.assertIn('focus_pane_left = "x"', new)

    def test_removes_unfenced_tab_bar(self):
        drifted = TEMPLATE.replace(
            "sidebar_show_spaces = false",
            "sidebar_show_spaces = false\n" + HAND_TAB_BAR,
        )
        new, _, tabbar = converge.sanitize(drifted)
        self.assertGreaterEqual(tabbar, 1)
        self.assertNotIn("needs-you", new)
        self.assertIn("sidebar_show_spaces = false", new)

    def test_removes_multiline_unfenced_tab_bar(self):
        multiline = 'tab_bar_right = [\n  { type = "command", command = "x" },\n]\n'
        drifted = TEMPLATE + "\n" + multiline
        new, _, tabbar = converge.sanitize(drifted)
        self.assertEqual(tabbar, 3)
        self.assertNotIn('command = "x"', new)

    def test_preserves_fences_verbatim(self):
        converged = TEMPLATE + "\n" + TAB_BAR_FENCE + "\n" + SIDEBAR_FENCE
        new, bare, tabbar = converge.sanitize(converged)
        self.assertEqual(new, converged)
        self.assertEqual((bare, tabbar), (0, 0))

    def test_strips_only_bare_table_when_fence_also_present(self):
        # Both a fenced [ui.sidebar.agents] AND a stray bare one exist.
        drifted = TEMPLATE + "\n" + SIDEBAR_FENCE + "\n" + BARE_AGENTS
        new, bare, _ = converge.sanitize(drifted)
        self.assertEqual(bare, 1)
        # The fenced copy (with $group) survives; the bare copy is gone.
        self.assertIn('"$group"', new)
        self.assertEqual(new.count("[ui.sidebar.agents]"), 1)
        self.assertTrue(converge.has_group_rows(new))

    def test_idempotent(self):
        drifted = TEMPLATE + "\n" + BARE_AGENTS + HAND_TAB_BAR + BARE_SPACES
        once, _, _ = converge.sanitize(drifted)
        twice, _, _ = converge.sanitize(once)
        self.assertEqual(once, twice)


class Check(unittest.TestCase):
    def test_template_without_fence_fails_check(self):
        self.assertFalse(converge.has_group_rows(TEMPLATE))

    def test_converged_fence_passes_check(self):
        self.assertTrue(converge.has_group_rows(TEMPLATE + SIDEBAR_FENCE))

    def test_fence_without_group_token_fails_check(self):
        no_group = (
            "# >>> herdr-radar sidebar block\n"
            "[ui.sidebar.agents]\n"
            'rows = [["state_icon", "agent"]]\n'
            "# <<< herdr-radar sidebar block\n"
        )
        self.assertFalse(converge.has_group_rows(TEMPLATE + no_group))

    def test_sanitize_then_rebuild_recovers(self):
        # Simulate: drift stripped, then radar configure rebuilds the fence.
        drifted = TEMPLATE + "\n" + BARE_AGENTS + HAND_TAB_BAR
        stripped, _, _ = converge.sanitize(drifted)
        rebuilt = stripped + "\n" + SIDEBAR_FENCE
        self.assertTrue(converge.has_group_rows(rebuilt))


if __name__ == "__main__":
    unittest.main()
