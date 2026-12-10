.PHONY: lint test build

TEST_PACKAGES := ./...
ifneq ($(strip $(TEST_FILES)),)
TEST_PACKAGES := $(sort $(addprefix ./,$(dir $(TEST_FILES))))
endif

lint:
	go vet ./...

test:
	go test $(TEST_PACKAGES)

build:
	go build -o aidecli .
