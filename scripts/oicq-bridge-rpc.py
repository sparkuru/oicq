#!/usr/bin/env python3
"""One RPC against the in-process bot bridge, no Node required.

    oicq-bridge-rpc.py --socket ~/.oicq/bot.sock --token-file ~/.oicq/bot.token state
    oicq-bridge-rpc.py ... send.text '{"chat":"我的手机","text":"hi"}'

The bridge speaks NDJSON over a unix socket: `hello` with the token, then one
`rpc` per call. This exists so monitoring (scripts/soak.sh) and fault injection
(scripts/qq-fault-inject.sh) can sample the bridge without paying for a Node
start-up or a second long-lived client on every sample.

Prints the RPC result as JSON on stdout. Exit status: 0 on `ok`, 2 on an RPC
error (the error object is printed), 3 on connect/handshake failure.
"""

from __future__ import annotations

import argparse
import json
import socket
import sys


def exchange(path, token, method, params, timeout, with_hello=False):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(path)
    except OSError as error:
        print(f"connect {path}: {error}", file=sys.stderr)
        return 3

    stream = sock.makefile("rwb")
    try:
        stream.write(json.dumps({"type": "hello", "token": token}).encode() + b"\n")
        stream.flush()
        hello = json.loads(stream.readline() or b"{}")
        if not hello.get("ok"):
            print(f"hello rejected: {hello.get('error', hello)}", file=sys.stderr)
            return 3
        if with_hello and method == "":
            print(json.dumps(hello, ensure_ascii=False))
            return 0
        stream.write(
            json.dumps({"type": "rpc", "id": "1", "method": method, "params": params}).encode() + b"\n"
        )
        stream.flush()
        while True:
            line = stream.readline()
            if not line:
                print("bridge closed the connection", file=sys.stderr)
                return 3
            message = json.loads(line)
            kind = message.get("type")
            if kind == "hello":
                continue
            if kind == "event":
                continue
            if kind == "rpc" and str(message.get("id")) == "1":
                if message.get("ok"):
                    result = message.get("result")
                    if with_hello:
                        print(json.dumps({"hello": hello, "result": result}, ensure_ascii=False))
                    else:
                        print(json.dumps(result, ensure_ascii=False))
                    return 0
                print(json.dumps(message.get("error") or message, ensure_ascii=False))
                return 2
    finally:
        try:
            stream.close()
        finally:
            sock.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--socket", required=True, help="bridge socket path")
    parser.add_argument("--token-file", required=True, help="file holding the bridge token")
    parser.add_argument("--timeout", type=float, default=5.0, help="socket timeout in seconds")
    parser.add_argument("--hello", action="store_true", help="wrap the answer with the hello frame (cursor)")
    parser.add_argument("method", nargs="?", default="", help="RPC method, e.g. state; empty prints hello only")
    parser.add_argument("params", nargs="?", default="{}", help="JSON object of params (default {})")
    args = parser.parse_args(argv)

    try:
        with open(args.token_file, "r", encoding="utf-8") as handle:
            token = handle.read().strip()
    except OSError as error:
        print(f"token file: {error}", file=sys.stderr)
        return 3
    try:
        params = json.loads(args.params or "{}")
    except json.JSONDecodeError as error:
        print(f"params must be JSON: {error}", file=sys.stderr)
        return 2

    return exchange(args.socket, token, args.method, params, args.timeout, args.hello)


if __name__ == "__main__":
    raise SystemExit(main())
