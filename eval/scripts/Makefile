.PHONY: help analyze test

help:
	@cd ../.. && node_modules/.bin/bun eval/scripts/analyze.ts --help

analyze:
	@cd ../.. && node_modules/.bin/bun eval/scripts/analyze.ts $(ARGS)

test:
	@$(MAKE) -C ../.. test TEST_FILES=tests/trajectory-eval.test.ts
