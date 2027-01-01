/*
 * Prints the secret a Chromium browser keeps in the desktop keyring, so that Birdbrain can decrypt
 * the cookies of the sites the Operator picked (#2949, ADR-0052).
 *
 * Usage: birdbrain-keyring-secret <application>
 *
 * <application> is the value of the one attribute a Chromium browser stores its key under, such as
 * "chrome". Standard output carries the secret and nothing else, with no newline. GLib can write
 * debug text to standard output, for example under G_MESSAGES_DEBUG, so the program takes the
 * output for itself before it opens a library. The exit status says what happened, and
 * src/main/services/persona/browserImport/chromiumKey.ts reads it.
 *
 * libsecret is opened when the program runs and not linked, so building this needs a C compiler
 * and no development package, and a computer without libsecret gets an exit status in place of a
 * loader error. The declarations below are the parts of its public interface, and GLib's, that
 * the program calls.
 */

#define _GNU_SOURCE

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <unistd.h>

enum {
  FOUND = 0,
  /* The keyring answered and holds no such secret. */
  MISSING = 2,
  /* The keyring, or the item in it, stayed locked: the unlock prompt was closed or refused. */
  LOCKED = 3,
  /* No libsecret, or no keyring service answered. */
  UNAVAILABLE = 4,
  USAGE = 64
};

typedef struct GList {
  void *data;
  struct GList *next;
  struct GList *prev;
} GList;

typedef struct {
  uint32_t domain;
  int code;
  char *message;
} GError;

/* SecretSearchFlags */
enum { SEARCH_ALL = 1 << 1, SEARCH_UNLOCK = 1 << 2, SEARCH_LOAD_SECRETS = 1 << 3 };

/* SECRET_ERROR_IS_LOCKED, G_IO_ERROR_CANCELLED, G_IO_ERROR_PERMISSION_DENIED and
 * G_DBUS_ERROR_ACCESS_DENIED */
enum { SECRET_LOCKED = 2, IO_PERMISSION_DENIED = 14, IO_CANCELLED = 19, DBUS_ACCESS_DENIED = 9 };

typedef unsigned int (*HashFunction)(const void *);
typedef int (*EqualFunction)(const void *, const void *);

#define LOAD(library, type, name)            \
  type name = (type)dlsym(library, #name);   \
  if (name == NULL) return UNAVAILABLE

/* Returns a descriptor for the real standard output, and leaves /dev/null in its place and in that
 * of standard error. -1 when that fails. */
static int take_output(void) {
  int output = fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3);
  int nowhere = open("/dev/null", O_WRONLY | O_CLOEXEC);
  if (output < 0 || nowhere < 0) return -1;
  if (dup2(nowhere, STDOUT_FILENO) < 0 || dup2(nowhere, STDERR_FILENO) < 0) return -1;
  return output;
}

static int write_all(int output, const char *bytes, size_t length) {
  while (length > 0) {
    ssize_t written = write(output, bytes, length);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) return 0;
    bytes += written;
    length -= (size_t)written;
  }
  return 1;
}

int main(int argc, char **argv) {
  if (argc != 2 || argv[1][0] == '\0') return USAGE;
  int output = take_output();
  if (output < 0) return UNAVAILABLE;

  void *secret = dlopen("libsecret-1.so.0", RTLD_NOW | RTLD_LOCAL);
  void *glib = dlopen("libglib-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
  if (secret == NULL || glib == NULL) return UNAVAILABLE;

  LOAD(glib, HashFunction, g_str_hash);
  LOAD(glib, EqualFunction, g_str_equal);
  typedef void *(*NewTable)(HashFunction, EqualFunction);
  LOAD(glib, NewTable, g_hash_table_new);
  typedef int (*Insert)(void *, void *, void *);
  LOAD(glib, Insert, g_hash_table_insert);
  typedef void (*SetName)(const char *);
  LOAD(glib, SetName, g_set_application_name);
  typedef GList *(*Search)(void *, const void *, void *, int, void *, GError **);
  LOAD(secret, Search, secret_service_search_sync);
  typedef uint32_t (*GetQuark)(void);
  LOAD(secret, GetQuark, secret_error_get_quark);
  typedef uint32_t (*TryString)(const char *);
  LOAD(glib, TryString, g_quark_try_string);
  typedef int (*IsLocked)(void *);
  LOAD(secret, IsLocked, secret_item_get_locked);
  typedef void *(*GetSecret)(void *);
  LOAD(secret, GetSecret, secret_item_get_secret);
  typedef const char *(*GetValue)(void *, size_t *);
  LOAD(secret, GetValue, secret_value_get);
  typedef void (*Unref)(void *);
  LOAD(secret, Unref, secret_value_unref);

  /* A keyring that asks for permission names the program that asked. */
  g_set_application_name("Birdbrain");

  void *attributes = g_hash_table_new(g_str_hash, g_str_equal);
  g_hash_table_insert(attributes, "application", argv[1]);

  /* No schema: Chromium finds its key by the attribute alone, and items an old version wrote have
   * no schema name to match. */
  GError *error = NULL;
  GList *items = secret_service_search_sync(
      NULL, NULL, attributes, SEARCH_ALL | SEARCH_UNLOCK | SEARCH_LOAD_SECRETS, NULL, &error);

  if (error != NULL) {
    if (error->domain == secret_error_get_quark() && error->code == SECRET_LOCKED) return LOCKED;
    if (error->domain == g_quark_try_string("g-io-error-quark") &&
        (error->code == IO_CANCELLED || error->code == IO_PERMISSION_DENIED)) {
      return LOCKED;
    }
    if (error->domain == g_quark_try_string("g-dbus-error-quark") &&
        error->code == DBUS_ACCESS_DENIED) {
      return LOCKED;
    }
    return UNAVAILABLE;
  }

  int status = MISSING;
  for (GList *entry = items; entry != NULL; entry = entry->next) {
    if (secret_item_get_locked(entry->data)) {
      status = LOCKED;
      continue;
    }
    void *value = secret_item_get_secret(entry->data);
    if (value == NULL) {
      /* The item is there, and its secret did not load. */
      if (status == MISSING) status = UNAVAILABLE;
      continue;
    }
    size_t length = 0;
    const char *bytes = secret_value_get(value, &length);
    if (length > 0) {
      int written = write_all(output, bytes, length);
      secret_value_unref(value);
      return written ? FOUND : UNAVAILABLE;
    }
    secret_value_unref(value);
  }
  return status;
}
