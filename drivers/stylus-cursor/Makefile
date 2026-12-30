CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra -fPIC
LDFLAGS ?= -shared -ldl
PREFIX ?= /usr/local

TARGET = libdbr-stylus-cursor.so

all: $(TARGET)

$(TARGET): dbr-stylus-cursor.c
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

install: $(TARGET)
	install -d $(DESTDIR)$(PREFIX)/lib
	install -m 755 $(TARGET) $(DESTDIR)$(PREFIX)/lib/.$(TARGET).tmp
	mv -f $(DESTDIR)$(PREFIX)/lib/.$(TARGET).tmp $(DESTDIR)$(PREFIX)/lib/$(TARGET)

clean:
	rm -f $(TARGET)

.PHONY: all install clean
