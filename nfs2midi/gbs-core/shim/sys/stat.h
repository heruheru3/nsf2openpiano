#ifndef _SHIM_SYS_STAT_H
#define _SHIM_SYS_STAT_H
#include <sys/types.h>
struct stat {
  off_t st_size;
  mode_t st_mode;
};
int stat(const char *path, struct stat *buf);
int fstat(int fd, struct stat *buf);
#define S_IFMT 0170000
#define S_IFREG 0100000
#define S_IFDIR 0040000
#define S_ISREG(m) (((m) & S_IFMT) == S_IFREG)
#define S_ISDIR(m) (((m) & S_IFMT) == S_IFDIR)
#endif
