package main

import (
	"flag"
	"fmt"
	"io"
	"slices"
	"strings"
)

func parseQuery(op string, args []string) (map[string]any, bool, error) {
	fs := flag.NewFlagSet(op, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var asJSON bool
	if op != "cat" {
		fs.BoolVar(&asJSON, "json", false, "print the complete JSON response")
	}
	switch op {
	case "cat":
	case "ls":
		fs.String("after", "", "page cursor")
	case "stat":
		fs.Bool("follow-links", false, "inspect the target")
	case "tree", "rg", "find":
		fs.Int("depth", 0, "walk depth")
		fs.Int("limit", 0, "page budget")
		fs.String("after", "", "page cursor")
		fs.Bool("follow-links", false, "follow links during traversal")
		if op == "find" {
			fs.String("name", "", "name glob")
			fs.String("kind", "", "resource kind")
			fs.String("entry-type", "", "entry type")
		}
	case "read":
		fs.Int("offset", 0, "content offset")
		fs.String("expected-version", "", "content version from a prior page")
	default:
		return nil, false, fmt.Errorf("unknown operation %q; run aidecli fs --help", op)
	}

	// Accept flags on either side of the path. Keep everything after -- literal.
	var positional, literal []string
	if end := slices.Index(args, "--"); end >= 0 {
		args, literal = args[:end], args[end+1:]
	}
	for len(args) > 0 {
		if err := fs.Parse(args); err != nil {
			return nil, false, err
		}
		args = fs.Args()
		if len(args) > 0 {
			positional = append(positional, args[0])
			args = args[1:]
		}
	}
	positional = append(positional, literal...)

	query := map[string]any{"op": op}
	if op == "cat" {
		if len(positional) != 1 {
			return nil, false, fmt.Errorf("usage: aidecli fs cat PATH")
		}
		query["op"] = "read"
	}
	if op == "rg" {
		if len(positional) == 0 || strings.TrimSpace(positional[0]) == "" {
			return nil, false, fmt.Errorf("rg requires a search string")
		}
		query["query"] = positional[0]
		positional = positional[1:]
	}
	if len(positional) > 1 {
		return nil, false, fmt.Errorf("expected at most one Aide FS path")
	}
	if len(positional) == 1 {
		if !strings.HasPrefix(positional[0], "/") {
			return nil, false, fmt.Errorf("Aide FS paths must start with /")
		}
		query["path"] = positional[0]
	} else if op == "ls" {
		query["path"] = "/"
	}
	fs.Visit(func(f *flag.Flag) {
		name := f.Name
		switch name {
		case "json":
			return
		case "follow-links":
			name = "followLinks"
		case "entry-type":
			name = "entryType"
		case "expected-version":
			name = "expectedVersion"
		}
		query[name] = f.Value.(flag.Getter).Get()
	})
	return query, asJSON, nil
}
