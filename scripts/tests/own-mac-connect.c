// Stands in for the runner's Runner.Worker, which connects to GitHub with macOS's own TLS: `connect HOST` prints whether
// that works, with no name whether this program can reach the service that TLS asks, com.apple.SecurityServer.
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
#include <Security/SecureTransport.h>
#include <netdb.h>
#include <servers/bootstrap.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static OSStatus get(SSLConnectionRef c, void *data, size_t *len) {
  size_t want = *len;
  for (*len = 0; *len < want;) {
    ssize_t n = read((int)(long)c, (char *)data + *len, want - *len);
    if (n <= 0) return errSSLClosedAbort;
    *len += n;
  }
  return noErr;
}

static OSStatus put(SSLConnectionRef c, const void *data, size_t *len) {
  return write((int)(long)c, data, *len) == (ssize_t)*len ? noErr : errSSLClosedAbort;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    mach_port_t port;
    puts(bootstrap_look_up(bootstrap_port, "com.apple.SecurityServer", &port) ? "refused" : "reached");
    return 0;
  }
  struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *to;
  struct timeval limit = {.tv_sec = 15};
  int s = socket(AF_INET, SOCK_STREAM, 0);
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  if (getaddrinfo(argv[1], "443", &hints, &to) || connect(s, to->ai_addr, to->ai_addrlen)) return puts("no network"), 0;
  SSLContextRef tls = SSLCreateContext(NULL, kSSLClientSide, kSSLStreamType);
  SSLSetIOFuncs(tls, get, put);
  SSLSetConnection(tls, (SSLConnectionRef)(long)s);
  SSLSetPeerDomainName(tls, argv[1], strlen(argv[1]));
  OSStatus failed = SSLHandshake(tls);
  if (failed) printf("failed %d\n", (int)failed);
  else puts("connected");
  return 0;
}
