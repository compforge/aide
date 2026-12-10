.PHONY: lint test

lint:
	$(MAKE) -C aide lint
	$(MAKE) -C cli lint

# Preserve legacy tests/... selections and route repository-relative paths to their component.
SERVICE_TEST_FILES := $(patsubst aide/%,%,$(filter-out cli/%,$(TEST_FILES)))
CLI_TEST_FILES := $(patsubst cli/%,%,$(filter cli/%,$(TEST_FILES)))

test:
ifeq ($(strip $(TEST_FILES)),)
	$(MAKE) -C aide test TEST_FILES=
	$(MAKE) -C cli test TEST_FILES=
else
ifneq ($(strip $(SERVICE_TEST_FILES)),)
	$(MAKE) -C aide test TEST_FILES="$(SERVICE_TEST_FILES)"
endif
ifneq ($(strip $(CLI_TEST_FILES)),)
	$(MAKE) -C cli test TEST_FILES="$(CLI_TEST_FILES)"
endif
endif
