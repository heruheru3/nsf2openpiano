/* Minimal freestanding runtime for the WebAssembly build of libgbs. */
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <ctype.h>
#include <errno.h>
#include <strings.h>
#include <sys/types.h>
#include <sys/stat.h>
#include <unistd.h>
#include <fcntl.h>

int errno = 0;

/* ---- FILE stubs ---- */
struct _shim_FILE { int dummy; };
static struct _shim_FILE s_stdin, s_stdout, s_stderr;
FILE *stdin = &s_stdin;
FILE *stdout = &s_stdout;
FILE *stderr = &s_stderr;

int fprintf(FILE *stream, const char *fmt, ...) { (void)stream; (void)fmt; return 0; }
int printf(const char *fmt, ...) { (void)fmt; return 0; }
int vfprintf(FILE *stream, const char *fmt, va_list ap) { (void)stream; (void)fmt; (void)ap; return 0; }
int snprintf(char *str, size_t size, const char *fmt, ...) { (void)fmt; if (str && size) str[0] = 0; return 0; }
int sprintf(char *str, const char *fmt, ...) { (void)fmt; if (str) str[0] = 0; return 0; }
int sscanf(const char *str, const char *fmt, ...) { (void)str; (void)fmt; return 0; }
FILE *fopen(const char *name, const char *mode) { (void)name; (void)mode; return NULL; }
int fclose(FILE *stream) { (void)stream; return 0; }
size_t fread(void *ptr, size_t size, size_t nmemb, FILE *stream) { (void)ptr; (void)size; (void)nmemb; (void)stream; return 0; }
size_t fwrite(const void *ptr, size_t size, size_t nmemb, FILE *stream) { (void)ptr; (void)size; (void)nmemb; (void)stream; return 0; }
int fseek(FILE *stream, long offset, int whence) { (void)stream; (void)offset; (void)whence; return -1; }
long ftell(FILE *stream) { (void)stream; return -1; }
int fputc(int c, FILE *stream) { (void)c; (void)stream; return 0; }
int fputs(const char *s, FILE *stream) { (void)s; (void)stream; return 0; }
int puts(const char *s) { (void)s; return 0; }
int fflush(FILE *stream) { (void)stream; return 0; }
int fileno(FILE *stream) { (void)stream; return -1; }
int rename(const char *oldpath, const char *newpath) { (void)oldpath; (void)newpath; return -1; }
int stat(const char *path, struct stat *buf) { (void)path; (void)buf; return -1; }
int fstat(int fd, struct stat *buf) { (void)fd; (void)buf; return -1; }
int open(const char *path, int flags, ...) { (void)path; (void)flags; return -1; }
int read(int fd, void *buf, size_t count) { (void)fd; (void)buf; (void)count; return -1; }
int write(int fd, const void *buf, size_t count) { (void)fd; (void)buf; (void)count; return -1; }
int close(int fd) { (void)fd; return -1; }
off_t lseek(int fd, off_t offset, int whence) { (void)fd; (void)offset; (void)whence; return -1; }
int unlink(const char *path) { (void)path; return -1; }
int usleep(unsigned int usec) { (void)usec; return 0; }
int atexit(void (*fn)(void)) { (void)fn; return 0; }
char *getenv(const char *name) { (void)name; return NULL; }
void exit(int status) { (void)status; __builtin_trap(); }
void abort(void) { __builtin_trap(); }

/* ---- memory allocator ---- */
typedef struct block {
  size_t size;
  int used;
  struct block *next;
} block;

extern unsigned char __heap_base;
static block *b_head = NULL;
static block *b_tail = NULL;
static unsigned char *b_bump = NULL;

static size_t align8(size_t n) { return (n + 7u) & ~(size_t)7u; }

static void heap_init(void) {
  b_bump = (unsigned char *)&__heap_base;
  b_bump = (unsigned char *)(((uintptr_t)b_bump + 15u) & ~(uintptr_t)15u);
  b_head = b_tail = NULL;
}

static int heap_reserve(size_t need) {
  size_t cur = __builtin_wasm_memory_size(0) * 65536u;
  size_t want = (size_t)(b_bump - (unsigned char *)&__heap_base) + need + 65536u;
  if (cur >= want) return 1;
  size_t pages = (want - cur + 65535u) / 65536u;
  long r = __builtin_wasm_memory_grow(0, pages);
  return r >= 0;
}

void *malloc(size_t size) {
  if (!b_bump) heap_init();
  if (size == 0) size = 1;
  size = align8(size);
  for (block *b = b_head; b; b = b->next) {
    if (!b->used && b->size >= size) {
      if (b->size >= size + sizeof(block) + 16u) {
        block *rest = (block *)((unsigned char *)(b + 1) + size);
        rest->size = b->size - size - sizeof(block);
        rest->used = 0;
        rest->next = b->next;
        b->size = size;
        b->next = rest;
        if (b_tail == b) b_tail = rest;
      }
      b->used = 1;
      return (void *)(b + 1);
    }
  }
  size_t need = sizeof(block) + size;
  if (!heap_reserve(need)) return NULL;
  block *b = (block *)b_bump;
  b->size = size;
  b->used = 1;
  b->next = NULL;
  if (b_tail) b_tail->next = b; else b_head = b;
  b_tail = b;
  b_bump += need;
  return (void *)(b + 1);
}

void free(void *ptr) {
  if (!ptr) return;
  block *b = ((block *)ptr) - 1;
  b->used = 0;
}

void *calloc(size_t nmemb, size_t size) {
  size_t total = nmemb * size;
  if (nmemb && total / nmemb != size) return NULL;
  void *p = malloc(total);
  if (p) memset(p, 0, total);
  return p;
}

void *realloc(void *ptr, size_t size) {
  if (!ptr) return malloc(size);
  if (size == 0) { free(ptr); return NULL; }
  block *b = ((block *)ptr) - 1;
  size_t old = b->size;
  if (old >= size) return ptr;
  void *np = malloc(size);
  if (!np) return NULL;
  memcpy(np, ptr, old);
  free(ptr);
  return np;
}

/* ---- string functions (built with -fno-builtin in this TU) ---- */
void *memcpy(void *dst, const void *src, size_t n) {
  unsigned char *d = (unsigned char *)dst;
  const unsigned char *s = (const unsigned char *)src;
  while (n--) *d++ = *s++;
  return dst;
}
void *memmove(void *dst, const void *src, size_t n) {
  unsigned char *d = (unsigned char *)dst;
  const unsigned char *s = (const unsigned char *)src;
  if (d < s) { while (n--) *d++ = *s++; }
  else { d += n; s += n; while (n--) *--d = *--s; }
  return dst;
}
void *memset(void *dst, int c, size_t n) {
  unsigned char *d = (unsigned char *)dst;
  while (n--) *d++ = (unsigned char)c;
  return dst;
}
int memcmp(const void *a, const void *b, size_t n) {
  const unsigned char *x = (const unsigned char *)a;
  const unsigned char *y = (const unsigned char *)b;
  for (size_t i = 0; i < n; i++) if (x[i] != y[i]) return (int)x[i] - (int)y[i];
  return 0;
}
size_t strlen(const char *s) { size_t n = 0; while (s[n]) n++; return n; }
int strcmp(const char *a, const char *b) {
  while (*a && *a == *b) { a++; b++; }
  return (int)(unsigned char)*a - (int)(unsigned char)*b;
}
int strncmp(const char *a, const char *b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    unsigned char x = (unsigned char)a[i], y = (unsigned char)b[i];
    if (x != y) return (int)x - (int)y;
    if (!x) return 0;
  }
  return 0;
}
char *strcpy(char *dst, const char *src) { char *d = dst; while ((*d++ = *src++)) {} return dst; }
char *strncpy(char *dst, const char *src, size_t n) {
  size_t i = 0;
  for (; i < n && src[i]; i++) dst[i] = src[i];
  for (; i < n; i++) dst[i] = 0;
  return dst;
}
char *strchr(const char *s, int c) {
  for (;; s++) { if (*s == (char)c) return (char *)s; if (!*s) return NULL; }
}
char *strrchr(const char *s, int c) {
  const char *last = NULL;
  for (;; s++) { if (*s == (char)c) last = s; if (!*s) break; }
  return (char *)last;
}
char *strstr(const char *haystack, const char *needle) {
  size_t nl = strlen(needle);
  if (!nl) return (char *)haystack;
  for (; *haystack; haystack++) if (strncmp(haystack, needle, nl) == 0) return (char *)haystack;
  return NULL;
}
char *strerror(int errnum) { (void)errnum; return (char *)"error"; }
int strcasecmp(const char *a, const char *b) {
  for (;; a++, b++) {
    int x = tolower((unsigned char)*a), y = tolower((unsigned char)*b);
    if (x != y) return x - y;
    if (!x) return 0;
  }
}
int strncasecmp(const char *a, const char *b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    int x = tolower((unsigned char)a[i]), y = tolower((unsigned char)b[i]);
    if (x != y) return x - y;
    if (!x) return 0;
  }
  return 0;
}

/* ---- ctype ---- */
int isspace(int c) { return c == ' ' || (c >= '\t' && c <= '\r'); }
int isdigit(int c) { return c >= '0' && c <= '9'; }
int isalpha(int c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
int isalnum(int c) { return isalpha(c) || isdigit(c); }
int isxdigit(int c) { return isdigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'); }
int isprint(int c) { return c >= 0x20 && c < 0x7f; }
int tolower(int c) { return (c >= 'A' && c <= 'Z') ? c + 32 : c; }
int toupper(int c) { return (c >= 'a' && c <= 'z') ? c - 32 : c; }

/* ---- numeric helpers ---- */
int abs(int x) { return x < 0 ? -x : x; }
long strtol(const char *nptr, char **endptr, int base) {
  const char *s = nptr;
  while (isspace((unsigned char)*s)) s++;
  int neg = 0;
  if (*s == '+' || *s == '-') { neg = (*s == '-'); s++; }
  if (base == 0) base = 10;
  unsigned long v = 0;
  int any = 0;
  for (;; s++) {
    int c = (unsigned char)*s, d;
    if (c >= '0' && c <= '9') d = c - '0';
    else if (c >= 'a' && c <= 'z') d = c - 'a' + 10;
    else if (c >= 'A' && c <= 'Z') d = c - 'A' + 10;
    else break;
    if (d >= base) break;
    v = v * (unsigned long)base + (unsigned long)d;
    any = 1;
  }
  if (endptr) *endptr = (char *)(any ? s : nptr);
  return neg ? -(long)v : (long)v;
}
unsigned long strtoul(const char *nptr, char **endptr, int base) {
  return (unsigned long)strtol(nptr, endptr, base);
}
int atoi(const char *nptr) { return (int)strtol(nptr, NULL, 10); }
void qsort(void *base, size_t nmemb, size_t size, int (*compar)(const void *, const void *)) {
  unsigned char *a = (unsigned char *)base;
  for (size_t i = 1; i < nmemb; i++) {
    unsigned char tmp[256];
    if (size > sizeof(tmp)) return;
    memcpy(tmp, a + i * size, size);
    size_t j = i;
    while (j > 0 && compar(a + (j - 1) * size, tmp) > 0) {
      memcpy(a + j * size, a + (j - 1) * size, size);
      j--;
    }
    memcpy(a + j * size, tmp, size);
  }
}
static unsigned int rng_state = 1;
int rand(void) { rng_state = rng_state * 1103515245u + 12345u; return (int)((rng_state >> 16) & 0x7fff); }
void srand(unsigned int seed) { rng_state = seed; }
