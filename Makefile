SHELL := /bin/sh

.PHONY: setup start run test lint

INPUT ?= examples/run-input.json

setup:
	pnpm install --frozen-lockfile

start:
	node src/server.ts

run:
	node src/cli.ts "$(INPUT)"

test:
	pnpm test

lint:
	pnpm lint
