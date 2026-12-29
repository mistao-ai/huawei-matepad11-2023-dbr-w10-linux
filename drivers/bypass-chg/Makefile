obj-m += dby-chg.o

KDIR ?= /lib/modules/$(shell uname -r)/build

all:
	$(MAKE) -C $(KDIR) M=$(CURDIR) modules

clean:
	$(MAKE) -C $(KDIR) M=$(CURDIR) clean
	rm -f test_bypass_core

test:
	$(CC) -Wall -Wextra -Werror -O2 test_bypass_core.c -o test_bypass_core && ./test_bypass_core
