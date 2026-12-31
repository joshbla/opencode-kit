/*
 * Physical footprint of every process macOS lets the current user read, via
 * proc_pid_rusage(). Unlike RSS, the footprint keeps counting pages after they
 * are compressed or swapped out.
 *
 * Output, one line per live process: <pid> <ri_phys_footprint bytes>, or
 * "<pid> -" when macOS withholds it (other users' processes). Processes that
 * exited are left out. No names, arguments or other process
 * data are read.
 */

#include <errno.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/types.h>

/* Room for processes started between sizing the buffer and filling it. */
#define SPARE_PIDS 256

int main(void) {
  int expected = proc_listallpids(NULL, 0);
  if (expected <= 0) return 1;
  size_t capacity = (size_t)expected + SPARE_PIDS;
  pid_t *pids = calloc(capacity, sizeof(pid_t));
  if (pids == NULL) return 1;
  int count = proc_listallpids(pids, (int)(capacity * sizeof(pid_t)));
  if (count <= 0 || (size_t)count >= capacity) {
    free(pids);
    return 1;
  }
  for (int i = 0; i < count && (size_t)i < capacity; i++) {
    if (pids[i] <= 0) continue;
    struct rusage_info_v0 info;
    if (proc_pid_rusage(pids[i], RUSAGE_INFO_V0, (rusage_info_t *)&info) != 0) {
      if (errno != ESRCH) printf("%d -\n", pids[i]);
      continue;
    }
    printf("%d %llu\n", pids[i], (unsigned long long)info.ri_phys_footprint);
  }
  free(pids);
  return fflush(stdout) != 0 || ferror(stdout) ? 1 : 0;
}
