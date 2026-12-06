"""Compare exported migration SQL offline. Input directories contain <version>*.sql.
Use pglast 8.9. SQL bodies, identifiers and literal values participate in equality.
"""
import argparse
import hashlib
import json
from pathlib import Path
from pglast import parser

POSITIONS = {"location", "payload_location", "stmt_location", "stmt_len", "arg_location",
             "rexpr_list_start", "rexpr_list_end"}

def syntax(node):
    if isinstance(node, dict):
        return {k: syntax(v) for k, v in node.items() if k not in POSITIONS}
    if isinstance(node, list):
        return [syntax(v) for v in node]
    return node

def parsed(path):
    return syntax(json.loads(parser.parse_sql_json(path.read_text(encoding="utf-8"))))["stmts"]

def routine_tokens(tree):
    # Only normalize function source. Keep string literals and identifier spelling.
    for entry in tree:
        function = entry["stmt"].get("CreateFunctionStmt", {})
        for option in function.get("options", []):
            elem = option["DefElem"]
            if elem["defname"] != "as":
                continue
            for item in elem["arg"]["List"]["items"]:
                body = item["String"]["sval"]
                item["String"]["sval"] = [
                    (t.name, body[t.start:t.end + 1]) for t in parser.scan(body)
                    if t.name not in {"SQL_COMMENT", "C_COMMENT"}
                ]
    return tree

def digest(tree):
    data = json.dumps(tree, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(data).hexdigest()

def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("hosted_export", type=Path)
    cli.add_argument("canonical", type=Path)
    args = cli.parse_args()
    rows = []
    for file in sorted(args.hosted_export.glob("*.sql")):
        version = file.name[:14]
        assert len(version)==14 and version.isdigit()
        [source] = args.canonical.glob(version+"*.sql")
        left, right = parsed(file), parsed(source)
        rows.append(dict(version=version, statements=len(left), canonicalStatements=len(right),
                         hostedASTsha256=digest(left),candidateASTsha256=digest(right), identical=left==right,
                         routineTokensAndASTIdentical=routine_tokens(left)==routine_tokens(right)))
    assert len(rows)==11
    print(json.dumps(rows, indent=2))

if __name__ == "__main__":
    main()
