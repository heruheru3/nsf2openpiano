#ifndef _SHIM_STDIO_H
#define _SHIM_STDIO_H
#include <stddef.h>
#include <stdarg.h>
typedef struct _shim_FILE FILE;
extern FILE *stdin, *stdout, *stderr;
#define EOF (-1)
#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2
int fprintf(FILE *stream, const char *fmt, ...);
int printf(const char *fmt, ...);
int vfprintf(FILE *stream, const char *fmt, va_list ap);
int snprintf(char *str, size_t size, const char *fmt, ...);
int sprintf(char *str, const char *fmt, ...);
int sscanf(const char *str, const char *fmt, ...);
FILE *fopen(const char *name, const char *mode);
int fclose(FILE *stream);
int rename(const char *oldpath, const char *newpath);
size_t fread(void *ptr, size_t size, size_t nmemb, FILE *stream);
size_t fwrite(const void *ptr, size_t size, size_t nmemb, FILE *stream);
int fseek(FILE *stream, long offset, int whence);
long ftell(FILE *stream);
int fputc(int c, FILE *stream);
int fputs(const char *s, FILE *stream);
int puts(const char *s);
int fflush(FILE *stream);
int fileno(FILE *stream);
#endif
