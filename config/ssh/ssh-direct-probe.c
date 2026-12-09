/*
 * Fast dual-stack (IPv4/IPv6) TCP reachability probe for OpenSSH Match exec.
 *
 * Usage: ssh-direct-probe <host> <port> [timeout_ms]
 * Exit 0 if a TCP handshake succeeds within timeout_ms (default 1500ms, or
 * SSH_DIRECT_PROBE_TIMEOUT_MS), exit 1 otherwise.
 */
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

static long long now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000L);
}

static long parse_timeout_ms(int argc, char **argv) {
    const char *raw = NULL;
    if (argc >= 4 && argv[3][0] != '\0') {
        raw = argv[3];
    } else {
        raw = getenv("SSH_DIRECT_PROBE_TIMEOUT_MS");
    }
    if (raw == NULL || raw[0] == '\0') {
        return 1500;
    }
    char *end = NULL;
    long v = strtol(raw, &end, 10);
    if (end == raw || *end != '\0' || v < 50 || v > 30000) {
        return 1500;
    }
    return v;
}

int main(int argc, char **argv) {
    if (argc < 3 || argc > 4) {
        return 2;
    }

    const char *host = argv[1];
    const char *port = argv[2];
    long timeout_ms = parse_timeout_ms(argc, argv);
    long long deadline = now_ms() + timeout_ms;

    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;

    struct addrinfo *res = NULL;
    if (getaddrinfo(host, port, &hints, &res) != 0 || res == NULL) {
        return 1;
    }

    int ok = 0;
    for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
        long long remaining = deadline - now_ms();
        if (remaining <= 0) {
            break;
        }

        int fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0) {
            continue;
        }

        int flags = fcntl(fd, F_GETFL, 0);
        if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
            close(fd);
            continue;
        }

        int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
        if (rc == 0) {
            ok = 1;
            close(fd);
            break;
        }

        if (errno == EINPROGRESS) {
            struct pollfd pfd;
            pfd.fd = fd;
            pfd.events = POLLOUT;
            pfd.revents = 0;

            int prc;
            do {
                remaining = deadline - now_ms();
                if (remaining <= 0) {
                    prc = 0;
                    break;
                }
                prc = poll(&pfd, 1, (int)remaining);
            } while (prc < 0 && errno == EINTR);

            if (prc > 0 && (pfd.revents & (POLLOUT | POLLERR | POLLHUP))) {
                int so_err = 0;
                socklen_t len = sizeof(so_err);
                if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &len) == 0 && so_err == 0) {
                    ok = 1;
                    close(fd);
                    break;
                }
            }
        }

        close(fd);
    }

    freeaddrinfo(res);
    return ok ? 0 : 1;
}
