CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra -fPIC
LDFLAGS ?= -shared -ldl
PREFIX ?= /usr/local

TARGET = libdbr-no-dpms.so

all: $(TARGET)

$(TARGET): dbr-no-dpms.c
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

install: $(TARGET)
	install -d $(DESTDIR)$(PREFIX)/lib
	install -m 755 $(TARGET) $(DESTDIR)$(PREFIX)/lib/$(TARGET)

clean:
	rm -f $(TARGET)

.PHONY: all install clean
