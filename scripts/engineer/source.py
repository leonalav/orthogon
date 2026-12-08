"""Parse Python and validate JSON as data. Source text itself stays in the shared index."""

import ast
import json
import re
import sys


def utf16(text):
    return len(text.encode("utf-16-le")) // 2


def json_diagnostic(text):
    def reject_constant(_):
        raise ValueError("nonstandard number")

    try:
        json.loads(text, parse_int=str, parse_float=str, parse_constant=reject_constant)
        return []
    except json.JSONDecodeError as error:
        position, reason = error.pos, error.msg
    except ValueError:
        tokens = re.finditer(r'"(?:[^"\\]|\\.)*"|-?Infinity|NaN', text, re.DOTALL)
        constant = next(token for token in tokens if not token[0].startswith('"'))
        position, reason = constant.start(), "Nonstandard numeric constant"
    except RecursionError:
        return [{"message": "JSON validation exceeded the parser's nesting limit."}]
    # JSONDecodeError.pos counts Unicode code points. Translate to the same
    # physical lines and UTF-16 columns as /engineer line reads.
    prefix = re.split(r"\r\n|\r|\n", text[:position])
    return [{"message": "JSON syntax error: " + reason + ".",
             "locator": {"line": len(prefix), "startColumn": utf16(prefix[-1]) + 1}}]


def python_outline(text):
    bom = text.startswith("\ufeff")
    source = text[1:] if bom else text
    lines = re.split(r"\r\n|\r|\n", source)
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        locator = {}
        if error.lineno and error.lineno > 0:
            line = error.lineno
            locator["line"] = line
            if error.offset and error.offset > 0 and line <= len(lines):
                locator["startColumn"] = utf16(lines[line - 1][:error.offset - 1]) + 1 + int(bom and line == 1)
        diagnostic = {"message": "Python syntax error."}
        if locator:
            diagnostic["locator"] = locator
        return {"diagnostics": [diagnostic]}
    except (RecursionError, ValueError):
        return {"diagnostics": [{"message": "Python syntax outline exceeded parser limits."}]}

    symbols = []

    def column(line, byte_offset):
        leading = lines[line - 1].encode("utf-8")[:byte_offset].decode("utf-8")
        return utf16(leading) + 1 + int(bom and line == 1)

    def walk(node, scope=(), in_class=False):
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            is_class = isinstance(node, ast.ClassDef)
            kind = "class" if is_class else "method" if in_class else "function"
            line, start = node.lineno, column(node.lineno, node.col_offset)
            if node.decorator_list:
                line = min(decorator.lineno for decorator in node.decorator_list)
                first = lines[line - 1]
                start = utf16(first[:len(first) - len(first.lstrip(" \t\f"))]) + 1 + int(bom and line == 1)
            symbols.append({"name": node.name, "kind": kind, "scope": scope, "lines": [line, node.end_lineno],
                            "startColumn": start, "endColumn": column(node.end_lineno, node.end_col_offset)})
            scope = (*scope, node.name)
            in_class = is_class
        for nested in ast.iter_child_nodes(node):
            walk(nested, scope, in_class)

    walk(tree)
    return {"symbols": symbols, "diagnostics": []}


text = sys.stdin.buffer.read().decode("utf-8")
result = python_outline(text) if sys.argv[1] == "python" else {"diagnostics": json_diagnostic(text)}
print(json.dumps(result))
