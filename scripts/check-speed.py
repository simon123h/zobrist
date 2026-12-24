#!/usr/bin/env python3
"""Finds database operations that a change makes clearly more expensive.

scripts/check-speed.py measure BASE RESULTS
    Builds the example `operations` of zobrist-store from the commit BASE and from the working
    tree, measures both on the same generated games and writes RESULTS as JSON.
scripts/check-speed.py report RESULTS
    Prints a table in Markdown. Exit 1 if an operation got clearly more expensive, unless the
    description of the pull request, in the variable DESCRIPTION, accepts it with a line
        Slower on purpose: OPERATION, because REASON

Shared machines make times useless, so this counts what hardly varies between runs: processor
instructions under Valgrind, bytes read and written, and flushes to the disk. It cannot see how
long a disk takes, how long threads wait for each other, or memory use. Needs valgrind and strace.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

GAMES = 200_000
WRITING = {"save games one by one", "add a batch of games", "import a PGN"}
# A cost has to grow by more than this share, and by more than this amount, to count as slower.
# Two builds of the same code differed by up to 0.4% in instructions, unrelated changes by up to
# 1.6%. Bytes differed by a few, and flushes never.
LIMITS = {
    "instructions": (0.05, 1_000_000),
    "bytes": (0.05, 65_536),
    "flushes": (0, 0),
}
FLUSHES = "fsync,fdatasync,sync_file_range,syncfs,msync"
ACCEPTANCE = re.compile(r"^Slower on purpose: (.+?), because (?!REASON\b)\S", re.MULTILINE)


def run(*command, **options):
    return subprocess.run([str(part) for part in command], check=True, **options)


def output(*command, **options):
    return run(*command, stdout=subprocess.PIPE, text=True, **options).stdout


def build(source, target, program):
    """Builds the example of one version. An older version may not have it."""
    if not (source / "crates/store/examples/operations.rs").exists():
        return False
    # Cargo reads the toolchain of the version from its folder. Each version needs a target folder
    # of its own, or Cargo takes the build of the one for the other.
    run("cargo", "build", "--release", "--locked", "--package", "zobrist-store",
        "--example", "operations", "--target-dir", target, cwd=source)
    shutil.copy2(target / "release/examples/operations", program)
    return True


def costs_by_function(profile):
    """Adds up the instructions of each function in the output of Cachegrind."""
    costs, function = {}, ""
    for line in profile.read_text(errors="replace").splitlines():
        if line.startswith("fn="):
            # The hash at the end changes with the folder of the build.
            function = re.sub(r"::h[0-9a-f]{16}$", "", line[3:])
        elif line[:1].isdigit():
            costs[function] = costs.get(function, 0) + int(line.split()[1])
    return costs


def measure_operation(program, prepared, operation):
    """Runs an operation twice from the same files, once natively and once under Valgrind."""
    with tempfile.TemporaryDirectory(dir=prepared.parent) as scratch:
        scratch = Path(scratch)

        def folder(name):
            if operation not in WRITING:
                return prepared
            copy = scratch / name
            shutil.copytree(prepared, copy)
            return copy

        trace = scratch / "trace"
        native = output("strace", "--follow-forks", "--quiet=all", "--trace", FLUSHES,
                        "--output", trace, program, "run", operation, folder("native"))
        answers, read, written = native.split()
        # Lines of a call that another thread interrupts come in two parts.
        flushes = sum("resumed>" not in line and re.search(r"\w+\(", line) is not None
                      for line in trace.read_text().splitlines())
        profile = scratch / "profile"
        counted = output("valgrind", "--quiet", "--tool=cachegrind", "--cache-sim=no",
                         f"--cachegrind-out-file={profile}",
                         program, "run", operation, folder("counted"))
        if counted.split()[0] != answers:
            sys.exit(f"check-speed: {operation} gave different answers in two runs")
        functions = costs_by_function(profile)
    return {
        "answers": answers,
        "instructions": sum(functions.values()),
        "bytes": int(read) + int(written),
        "flushes": flushes,
        "functions": functions,
    }


def measure(base, results):
    for tool in ["valgrind", "strace"]:
        if shutil.which(tool) is None:
            sys.exit(f"check-speed: {tool} is missing. Install it with the system package manager")
    root = Path(output("git", "rev-parse", "--show-toplevel").strip())
    target = root / "target/speed"
    target.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target) as scratch:
        scratch = Path(scratch)
        earlier = scratch / "source"
        run("git", "worktree", "add", "--quiet", "--detach", earlier, base, cwd=root)
        try:
            versions = [side for side, source in [("base", earlier), ("head", root)]
                        if build(source, target / side, scratch / side)]
        finally:
            run("git", "worktree", "remove", "--force", earlier, cwd=root)

        # Both versions get the same games, and each stores them in its own way.
        games = scratch / "games"
        games.mkdir()
        run(scratch / "head", "generate", games, GAMES)
        for side in versions:
            prepared = scratch / f"{side}-files"
            prepared.mkdir()
            for source in games.iterdir():
                (prepared / source.name).symlink_to(source)
            run(scratch / side, "prepare", prepared)
            (prepared / "collection.pgn").unlink()

        operations = {side: output(scratch / side, "list").splitlines() for side in versions}
        jobs = [(operation, side) for operation in operations["head"] for side in versions
                if operation in operations[side]]
        # The counts do not depend on what else the machine does.
        with ThreadPoolExecutor(os.cpu_count()) as pool:
            measured = pool.map(
                lambda job: measure_operation(
                    scratch / job[1], scratch / f"{job[1]}-files", job[0]), jobs)
            found = {operation: {} for operation in operations["head"]}
            for (operation, side), costs in zip(jobs, measured):
                found[operation][side] = costs
    results.write_text(json.dumps(found))


def amount(value):
    for size, unit in [(1e9, " G"), (1e6, " M"), (1e3, " k")]:
        if value >= size:
            return f"{value / size:.1f}{unit}"
    return str(value)


def change(before, after):
    if before == after:
        return "same"
    return f"{(after - before) / before:+.1%}" if before else "new"


def blame(base, head):
    """Names the functions whose instructions grew the most."""
    growth = {name: cost - base["functions"].get(name, 0)
              for name, cost in head["functions"].items()}
    largest = sorted(growth, key=growth.get, reverse=True)[:3]
    return [f"`{name[:120]}` {amount(growth[name])} more" for name in largest if growth[name] > 0]


def report(results, description):
    found = json.loads(results.read_text())
    accepted = set(ACCEPTANCE.findall(description.replace("\r", "")))
    rows, slower, notes = [], [], []
    for operation, sides in found.items():
        head = sides["head"]
        if "base" not in sides:
            rows.append(f"| {operation} | {amount(head['instructions'])}, new "
                        f"| {amount(head['bytes'])}, new | {head['flushes']}, new |")
            continue
        base = sides["base"]
        cells = []
        for cost, (share, least) in LIMITS.items():
            before, after = base[cost], head[cost]
            cell = f"{amount(before)} → {amount(after)}, {change(before, after)}"
            if after - before > max(before * share, least):
                cell = f"**{cell}**"
                slower.append((operation, cost, before, after))
            cells.append(cell)
        rows.append(f"| {operation} | {' | '.join(cells)} |")
        if base["answers"] != head["answers"]:
            notes.append(f"`{operation}` gives other answers than before, so its costs may "
                         "not be comparable.")
        if any(name == operation and cost == "instructions" for name, cost, _, _ in slower):
            notes.append(f"In `{operation}` these functions grew most: "
                         + ", ".join(blame(base, head)) + ".")
    refused = sorted({operation for operation, *_ in slower} - accepted)
    if refused:
        print("## Slower than before\n")
    elif slower:
        print("## Slower on purpose\n")
    else:
        print("## No operation got clearly slower\n")
    for operation, cost, before, after in slower:
        state = "accepted" if operation in accepted else "not accepted"
        print(f"- `{operation}` needs {change(before, after)} {cost} "
              f"({amount(before)} → {amount(after)}), {state}")
    if refused:
        print("\nMake it cheaper, or accept it with a line in the description of the pull "
              "request and run the failed job again:\n\n```")
        for operation in refused:
            print(f"Slower on purpose: {operation}, because REASON")
        print("```")
    print(f"\n| Operation on {GAMES:,} generated games | Instructions | Bytes read and written "
          "| Flushes |\n|---|---|---|---|")
    print("\n".join(rows))
    for note in notes:
        print(f"\n{note}")
    # GitHub shows such a line on the page of the pull request.
    prefix = "::error::" if "GITHUB_ACTIONS" in os.environ else "check-speed: "
    for operation, cost, before, after in slower:
        if operation in refused:
            print(f"{prefix}{operation} needs {change(before, after)} {cost}", file=sys.stderr)
    return bool(refused)


def main():
    match sys.argv[1:]:
        case ["measure", base, results]:
            measure(base, Path(results))
        case ["report", results]:
            sys.exit(report(Path(results), os.environ.get("DESCRIPTION", "")))
        case _:
            sys.exit(__doc__)


if __name__ == "__main__":
    main()
