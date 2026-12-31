/*
 * Verified macOS OPENCODE_SESSION_ID and executable-path reader via
 * sysctl(CTL_KERN, KERN_PROCARGS2, pid).
 *
 * Unlike `ps eww`, KERN_PROCARGS2 returns NUL-delimited argv and environment
 * entries directly from the kernel, preserving entry boundaries. This helper
 * extracts ONLY an exact OPENCODE_SESSION_ID=<ses_...> environment entry and
 * the kernel exec_path, and never emits argv or any other environment data.
 *
 * Output format per successfully inspected PID (all fields NUL-terminated):
 *   <pid>\0<env_readable:0|1>\0<tag_or_empty>\0<exec_path>\0
 */

#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <sys/types.h>

#define MAX_BUFFER_BYTES (16u * 1024u * 1024u)

static const char SESSION_PREFIX[] = "OPENCODE_SESSION_ID=";
static const size_t SESSION_PREFIX_LEN = sizeof(SESSION_PREFIX) - 1;

static int is_valid_session_id(const char *s, size_t len) {
  if (len < 5 || len > 68) return 0; /* "ses_" + 1..64 alphanumeric chars */
  if (memcmp(s, "ses_", 4) != 0) return 0;
  for (size_t i = 4; i < len; i++) {
    unsigned char c = (unsigned char)s[i];
    int ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    if (!ok) return 0;
  }
  return 1;
}

static int parse_pid(const char *arg, pid_t *out) {
  if (arg == NULL || *arg == '\0') return 0;
  char *end = NULL;
  errno = 0;
  long val = strtol(arg, &end, 10);
  if (errno != 0 || end == arg || *end != '\0' || val <= 0 || val > INT_MAX) return 0;
  *out = (pid_t)val;
  return 1;
}

static void write_field(const char *data, size_t len) {
  if (len > 0) (void)fwrite(data, 1, len, stdout);
  (void)putchar('\0');
}

int main(int argc, char **argv) {
  if (argc <= 1) return 0;

  size_t cap = 262144;
  {
    int argmax = 0;
    size_t argmax_len = sizeof(argmax);
    int mib_max[2] = { CTL_KERN, KERN_ARGMAX };
    if (sysctl(mib_max, 2, &argmax, &argmax_len, NULL, 0) == 0 && argmax > 0) {
      cap = (size_t)argmax;
      if (cap > MAX_BUFFER_BYTES) cap = MAX_BUFFER_BYTES;
    }
  }

  char *buf = malloc(cap);
  if (buf == NULL) return 1;

  for (int i = 1; i < argc; i++) {
    pid_t pid = 0;
    if (!parse_pid(argv[i], &pid)) continue;

    int mib[3] = { CTL_KERN, KERN_PROCARGS2, (int)pid };
    size_t size = cap;
    int rc = sysctl(mib, 3, buf, &size, NULL, 0);
    while (rc != 0 && errno == ENOMEM && cap < MAX_BUFFER_BYTES) {
      size_t next_cap = cap * 2;
      if (next_cap > MAX_BUFFER_BYTES) next_cap = MAX_BUFFER_BYTES;
      char *grown = realloc(buf, next_cap);
      if (grown == NULL) {
        free(buf);
        return 1;
      }
      buf = grown;
      cap = next_cap;
      size = cap;
      rc = sysctl(mib, 3, buf, &size, NULL, 0);
    }
    if (rc != 0 || size < sizeof(int)) continue;

    int nargs = 0;
    memcpy(&nargs, buf, sizeof(int));
    if (nargs < 0 || nargs > 1000000) continue;

    const char *end = buf + size;
    const char *p = buf + sizeof(int);
    const char *exec_path = p;
    const char *exec_nul = memchr(p, '\0', (size_t)(end - p));
    if (exec_nul == NULL) continue;
    size_t exec_len = (size_t)(exec_nul - exec_path);
    p = exec_nul;

    /* Skip NUL padding between exec_path and argv[0]. If argv[0] is empty,
     * skipping all NULs shifts forward by one slot (consuming env[0] inside the
     * nargs skip loop rather than treating any argv string as env). Because
     * argv is never emitted, env[0] can never be printed as an argument. */
    while (p < end && *p == '\0') p++;

    int parsed_args = 0;
    for (; parsed_args < nargs && p < end; parsed_args++) {
      const char *arg_end = memchr(p, '\0', (size_t)(end - p));
      if (arg_end == NULL) {
        p = end;
        break;
      }
      p = arg_end + 1;
    }

    int env_readable = 0;
    const char *found_tag = NULL;
    size_t found_tag_len = 0;
    int tag_conflict = 0;

    if (parsed_args == nargs) {
      while (p < end) {
        if (*p == '\0') {
          p++;
          continue;
        }
        /* Non-SIP processes always carry env and/or apple[] strings after argv;
         * SIP-protected processes are truncated by XNU right after argv. */
        env_readable = 1;
        const char *entry_end = memchr(p, '\0', (size_t)(end - p));
        size_t entry_len = (entry_end == NULL) ? (size_t)(end - p) : (size_t)(entry_end - p);
        if (entry_len >= SESSION_PREFIX_LEN && memcmp(p, SESSION_PREFIX, SESSION_PREFIX_LEN) == 0) {
          const char *val = p + SESSION_PREFIX_LEN;
          size_t val_len = entry_len - SESSION_PREFIX_LEN;
          if (found_tag == NULL) {
            found_tag = val;
            found_tag_len = val_len;
          } else if (val_len != found_tag_len || memcmp(val, found_tag, val_len) != 0) {
            tag_conflict = 1;
          }
        }
        if (entry_end == NULL) break;
        p = entry_end + 1;
      }
    }

    char numbuf[32];
    int n = snprintf(numbuf, sizeof(numbuf), "%ld", (long)pid);
    if (n <= 0) continue;
    write_field(numbuf, (size_t)n);
    write_field(env_readable ? "1" : "0", 1);

    if (env_readable && !tag_conflict && found_tag != NULL && is_valid_session_id(found_tag, found_tag_len)) {
      write_field(found_tag, found_tag_len);
    } else {
      write_field("", 0);
    }

    write_field(exec_path, exec_len);
  }

  free(buf);
  return ferror(stdout) ? 1 : 0;
}
