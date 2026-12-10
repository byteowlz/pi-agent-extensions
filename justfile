# pi-agent-extensions
# Manage custom Pi coding agent extensions

set positional-arguments

EXTENSIONS_DIR := "~/.pi/agent/extensions"
SRC_DIR := justfile_directory()


# === Help ===

# List available commands
default:
    @just --list

# === Install ===

# Interactively pick extensions to install/update
install:
    #!/usr/bin/env bash
    set -euo pipefail

    src_dir="{{ SRC_DIR }}"
    dest_dir="${HOME}/.pi/agent/extensions"
    mkdir -p "$dest_dir"

    # Discover all extensions (dirs with index.ts, skip node_modules/.git/.octo)
    extensions=()
    for d in "$src_dir"/*/; do
        name=$(basename "$d")
        [[ "$name" == "node_modules" || "$name" == ".git" || "$name" == ".octo" ]] && continue
        [[ -f "$d/index.ts" ]] || continue
        extensions+=("$name")
    done

    if [[ ${#extensions[@]} -eq 0 ]]; then
        echo "No extensions found."
        exit 1
    fi

    # Build labels showing install status
    labels=()
    for name in "${extensions[@]}"; do
        if [[ -d "$dest_dir/$name" ]]; then
            labels+=("$name [installed]")
        else
            labels+=("$name")
        fi
    done

    # Pre-select already installed extensions
    selected_args=()
    for name in "${extensions[@]}"; do
        if [[ -d "$dest_dir/$name" ]]; then
            selected_args+=("--selected=$name [installed]")
        fi
    done

    echo "Select extensions to install/update (space to toggle, enter to confirm):"
    echo ""

    chosen=$(printf '%s\n' "${labels[@]}" | \
        gum choose --no-limit "${selected_args[@]}" --cursor-prefix="[ ] " --selected-prefix="[x] ") || true

    if [[ -z "$chosen" ]]; then
        echo "Nothing selected."
        exit 0
    fi

    # Parse selection back to extension names
    installed=0
    updated=0
    while IFS= read -r line; do
        name="${line% \[installed\]}"
        if [[ -d "$dest_dir/$name" ]]; then
            echo "Updating: $name"
            rm -rf "$dest_dir/$name"
            ((updated++)) || true
        else
            echo "Installing: $name"
            ((installed++)) || true
        fi
        cp -r "$src_dir/$name" "$dest_dir/$name"
        # Remove files that shouldn't be in the install target
        rm -f "$dest_dir/$name/package.json" "$dest_dir/$name/install.sh"
    done <<< "$chosen"

    bash "$src_dir/scripts/install-runtime-interactions.sh" "$src_dir" "$dest_dir"

    echo ""
    echo "Done: $installed installed, $updated updated."
    echo "Run /reload in pi to pick up changes."

# Install all extensions
install-all:
    #!/usr/bin/env bash
    set -euo pipefail

    src_dir="{{ SRC_DIR }}"
    dest_dir="${HOME}/.pi/agent/extensions"
    mkdir -p "$dest_dir"

    count=0
    for d in "$src_dir"/*/; do
        name=$(basename "$d")
        [[ "$name" == "node_modules" || "$name" == ".git" || "$name" == ".octo" ]] && continue
        [[ -f "$d/index.ts" ]] || continue

        if [[ -d "$dest_dir/$name" ]]; then
            echo "Updating: $name"
            rm -rf "$dest_dir/$name"
        else
            echo "Installing: $name"
        fi
        cp -r "$src_dir/$name" "$dest_dir/$name"
        rm -f "$dest_dir/$name/package.json" "$dest_dir/$name/install.sh"
        ((count++)) || true
    done

    bash "$src_dir/scripts/install-runtime-interactions.sh" "$src_dir" "$dest_dir"

    echo ""
    echo "Done: $count extensions installed."
    echo "Run /reload in pi to pick up changes."

# Verify a simulated deploy layout: relative imports, ajv, and the pinned vendor hash
verify-install:
    @node "{{ SRC_DIR }}/scripts/verify-install-layout.mjs"

# Reload every live Pi here (working ones when their turn ends); see pi-tui-rpc/README.md
reload-all *ARGS:
    node "{{ SRC_DIR }}/pi-tui-rpc/reload-all.mjs" {{ ARGS }}

# === Status ===

# Show which extensions are installed and their sync status
status:
    #!/usr/bin/env bash
    set -euo pipefail

    src_dir="{{ SRC_DIR }}"
    dest_dir="${HOME}/.pi/agent/extensions"

    printf "%-25s %s\n" "EXTENSION" "STATUS"
    printf "%-25s %s\n" "---------" "------"

    for d in "$src_dir"/*/; do
        name=$(basename "$d")
        [[ "$name" == "node_modules" || "$name" == ".git" || "$name" == ".octo" ]] && continue
        [[ -f "$d/index.ts" ]] || continue

        if [[ ! -d "$dest_dir/$name" ]]; then
            printf "%-25s %s\n" "$name" "not installed"
            continue
        fi

        # Compare index.ts to check if up-to-date
        if diff -q "$src_dir/$name/index.ts" "$dest_dir/$name/index.ts" > /dev/null 2>&1; then
            printf "%-25s %s\n" "$name" "up-to-date"
        else
            printf "%-25s %s\n" "$name" "outdated"
        fi
    done

    if [[ -d "$dest_dir/pi-tui-rpc" ]]; then
        if [[ -f "$dest_dir/runtime-interactions/wire.ts" && -f "$dest_dir/runtime-interactions/node_modules/ajv/package.json" ]]; then
            if diff -q "$src_dir/runtime-interactions/mod.ts" "$dest_dir/runtime-interactions/mod.ts" > /dev/null 2>&1; then
                printf "%-25s %s\n" "runtime-interactions" "up-to-date"
            else
                printf "%-25s %s\n" "runtime-interactions" "outdated"
            fi
        else
            printf "%-25s %s\n" "runtime-interactions" "not installed (pi-tui-rpc will fail)"
        fi
    fi

# === Uninstall ===

# Interactively pick extensions to uninstall
uninstall:
    #!/usr/bin/env bash
    set -euo pipefail

    src_dir="{{ SRC_DIR }}"
    dest_dir="${HOME}/.pi/agent/extensions"

    # Find installed extensions that come from this repo
    installed=()
    for d in "$src_dir"/*/; do
        name=$(basename "$d")
        [[ "$name" == "node_modules" || "$name" == ".git" || "$name" == ".octo" ]] && continue
        [[ -f "$d/index.ts" ]] || continue
        [[ -d "$dest_dir/$name" ]] && installed+=("$name")
    done

    if [[ ${#installed[@]} -eq 0 ]]; then
        echo "No extensions installed."
        exit 0
    fi

    echo "Select extensions to uninstall (space to toggle, enter to confirm):"
    echo ""

    chosen=$(printf '%s\n' "${installed[@]}" | \
        gum choose --no-limit --cursor-prefix="[ ] " --selected-prefix="[x] ") || true

    if [[ -z "$chosen" ]]; then
        echo "Nothing selected."
        exit 0
    fi

    count=0
    while IFS= read -r name; do
        echo "Removing: $name"
        rm -rf "$dest_dir/$name"
        ((count++)) || true
    done <<< "$chosen"

    echo ""
    echo "Done: $count extensions removed."
    echo "Run /reload in pi to pick up changes."

# === Publishing ===

SCOPE := "@byteowlz"
SKIP_DIRS := "node_modules .git .octo docs scripts .pi .trx pi-docs"

# Helper: check if a dir is an extension (has index.ts, not in skip list)
[private]
is-extension dir:
    #!/usr/bin/env bash
    name=$(basename "{{ dir }}")
    for skip in {{ SKIP_DIRS }}; do [[ "$name" == "$skip" ]] && exit 1; done
    [[ -f "{{ dir }}/index.ts" ]] && exit 0 || exit 1

# List all extensions and their publish status
publish-status:
    #!/usr/bin/env bash
    set -euo pipefail
    printf "%-30s %-10s %s\n" "EXTENSION" "SETUP" "NPM VERSION"
    printf "%-30s %-10s %s\n" "---------" "-----" "-----------"
    for d in "{{ SRC_DIR }}"/*/; do
        name=$(basename "$d")
        just is-extension "$d" 2>/dev/null || continue
        setup="no"
        npm_ver="-"
        [[ -f "$d/package.json" ]] && setup="yes"
        if [[ "$setup" == "yes" ]]; then
            npm_ver=$(npm view "{{ SCOPE }}/$name" version 2>/dev/null || echo "unpublished")
        fi
        printf "%-30s %-10s %s\n" "$name" "$setup" "$npm_ver"
    done

# Setup an extension for npm publishing
publish-setup name:
    #!/usr/bin/env bash
    set -euo pipefail
    ext_dir="{{ SRC_DIR }}/{{ name }}"
    if [[ ! -d "$ext_dir" || ! -f "$ext_dir/index.ts" ]]; then
        echo "Extension not found: {{ name }}"
        exit 1
    fi
    if [[ -f "$ext_dir/package.json" ]]; then
        echo "{{ name }} already has a package.json"
        gum confirm "Overwrite?" || exit 0
    fi
    # Extract description from README
    desc="Pi extension: {{ name }}"
    if [[ -f "$ext_dir/README.md" ]]; then
        first=$(head -n 1 "$ext_dir/README.md" | sed 's/^# *//')
        [[ -n "$first" ]] && desc="$first"
    fi
    # Collect files: all .ts, metadata, and subdirectories
    files_list='"*.ts", "README.md", "CHANGELOG.md", "LICENSE", "*.schema.json", "*.example.json"'
    for sub in "$ext_dir"/*/; do
        [[ -d "$sub" ]] || continue
        subname=$(basename "$sub")
        [[ "$subname" == "node_modules" || "$subname" == "dist" ]] && continue
        files_list="$files_list, \"$subname/**\""
    done
    cat > "$ext_dir/package.json" << EOFPKG
    {
      "name": "{{ SCOPE }}/{{ name }}",
      "version": "1.0.0",
      "description": "$desc",
      "type": "module",
      "keywords": ["pi-package", "pi-extension", "pi-coding-agent"],
      "files": [$files_list],
      "pi": {
        "extensions": ["./index.ts"]
      },
      "homepage": "https://github.com/byteowlz/pi-agent-extensions/tree/main/{{ name }}",
      "bugs": {
        "url": "https://github.com/byteowlz/pi-agent-extensions/issues"
      },
      "repository": {
        "type": "git",
        "url": "git+https://github.com/byteowlz/pi-agent-extensions.git",
        "directory": "{{ name }}"
      },
      "devDependencies": {
        "@earendil-works/pi-agent-core": "*",
        "@earendil-works/pi-ai": "*",
        "@earendil-works/pi-coding-agent": "*",
        "@earendil-works/pi-tui": "*"
      },
      "license": "MIT"
    }
    EOFPKG
    echo "Setup complete: {{ SCOPE }}/{{ name }}"
    echo "  just publish {{ name }}    # publish to npm"
    echo "  just publish-bump {{ name }}  # bump version"

# Setup all extensions for npm publishing
publish-setup-all:
    #!/usr/bin/env bash
    set -euo pipefail
    for d in "{{ SRC_DIR }}"/*/; do
        just is-extension "$d" 2>/dev/null || continue
        just publish-setup "$(basename "$d")"
    done

# Publish an extension to npm (use directory name, e.g. just publish auto-rename)
publish name:
    #!/usr/bin/env bash
    set -euo pipefail
    ext_dir="{{ SRC_DIR }}/{{ name }}"
    if [[ ! -f "$ext_dir/package.json" ]]; then
        echo "{{ name }} not set up yet. Run: just publish-setup {{ name }}"
        exit 1
    fi
    cd "$ext_dir"
    pkg_name=$(node -p "require('./package.json').name")
    echo "Publishing $pkg_name..."
    npm publish --access public

# Publish all set-up extensions to npm
publish-all:
    #!/usr/bin/env bash
    set -euo pipefail
    for d in "{{ SRC_DIR }}"/*/; do
        name=$(basename "$d")
        [[ -f "$d/package.json" && -f "$d/index.ts" ]] || continue
        [[ "$name" == "node_modules" ]] && continue
        echo "=== $name ==="
        just publish "$name"
    done

# Bump version of an extension (patch/minor/major)
publish-bump name level="patch":
    #!/usr/bin/env bash
    set -euo pipefail
    ext_dir="{{ SRC_DIR }}/{{ name }}"
    if [[ ! -f "$ext_dir/package.json" ]]; then
        echo "{{ name }} not set up yet. Run: just publish-setup {{ name }}"
        exit 1
    fi
    cd "$ext_dir"
    npm version {{ level }} --no-git-tag-version
    pkg_name=$(node -p "require('./package.json').name")
    new_ver=$(node -p "require('./package.json').version")
    echo "Bumped $pkg_name to $new_ver"

# === Development ===

# Lint all extensions
lint:
    bun run lint

# Lint and auto-fix
lint-fix:
    bun run lint:fix

# Type check all extensions
typecheck:
    bun run typecheck

# Enforceable gate: lint + pinned contract + tamper/stale-pin regressions.
# Repo-wide tsgo currently reports 18 pre-existing errors in unrelated
# extensions; use `just check-all` once those are fixed.
check:
    bun run lint
    bun scripts/verify-runtime-interactions.ts
    bun test runtime-interactions/contract-check.test.ts

# Fast, scoped contract check for the tracked pre-commit hook. Runs only when the
# vendored bundle, its SOURCE.json or contract-consuming code is staged.
pre-commit:
    #!/usr/bin/env bash
    set -euo pipefail
    staged="$(git diff --cached --name-only --diff-filter=ACMR)"
    if [[ -z "$staged" ]]; then
        echo "pre-commit: nothing staged"
        exit 0
    fi
    if ! printf '%s\n' "$staged" | grep -Eq '^(runtime-interactions/(protocol/runtime-interactions/|wire\.ts|interaction-(port|runtime|terminal|coverage)\.ts|mod\.ts|contract-check\.test\.ts)|pi-tui-rpc/(interaction-(adapter|source|continuity)\.ts|pi-command-engine\.ts|dispatch\.ts|hub\.ts|index\.ts)|pi-tui-rpc/(session-announce\.ts|session-announce-fixtures\.test\.ts|protocol/session-announce/)|scripts/verify-runtime-interactions\.ts|justfile|\.githooks/)'; then
        echo "pre-commit: no contract-relevant staged files; skipping contract check"
        exit 0
    fi
    echo "pre-commit: staged contract-relevant files; verifying pin + corpus"
    bun scripts/verify-runtime-interactions.ts --allow-local-only

# Enable the tracked hooks for this clone (per-clone; bypassable with --no-verify).
setup-hooks:
    chmod +x .githooks/pre-commit
    git config core.hooksPath .githooks
    echo "Git hooks installed: core.hooksPath=.githooks (bypass with git commit --no-verify)"

# Contract gate plus repo-wide typecheck
check-all: check
    bun run typecheck

# EAVS native codecs, routing and generation-failure regressions (no live model calls)
test-eavs:
    node --import jiti/register --test pi-eavs/*.test.ts

# Scoped EAVS lint and strict production/regression types
check-eavs:
    ./node_modules/.bin/biome check pi-eavs
    ./node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target ES2022 --module NodeNext --moduleResolution NodeNext pi-eavs/index.ts pi-eavs/generation-failure.test.ts

# Provider recovery, private corpus and guarded scheduler contracts (no live model calls)
test-error-recovery:
    bun test pi-error-recovery/ pi-schedule/

# Explicit private census/export/review/evaluation tooling; never run by the extension
error-corpus *ARGS:
    bun "{{ SRC_DIR }}/pi-error-recovery/dataset.ts" {{ ARGS }}

# Handoff request, replacement-context and synthetic Herdr launch contracts (no model calls)
test-edit-agent:
    bun test pi-edit-agent/

test-privacy:
    bun test pi-private/ pi-history-search/

# Qualify the exact standalone source archived by release packaging.
test-history-release REF="HEAD":
    bun scripts/sync-history-worker.mjs --check
    bash scripts/check-history-search-release.sh '{{REF}}'

test-handoff:
    bun test pi-session-tools/handoff*.test.ts

# Host-neutral protected-entry semantics/producers; no live root, vault or Session.
test-protected-prompts:
    bun test ./runtime-interactions/protected-contract.test.ts ./runtime-interactions/protected-prompts.test.ts ./runtime-interactions/private-ui-flow.test.ts ./pi-tui-rpc/private-ui.test.ts ./pi-ssh-key/ ./pi-sudo/ ./pi-kyz/

check-protected-prompts: test-protected-prompts
    ./node_modules/.bin/tsc --project runtime-interactions/tsconfig.protected-prompts.json
    bun build runtime-interactions/protected-prompts.ts --target browser --outdir target/protected-prompts-browser

# Canonical native management metadata and exact source-owned mutations; synthetic agents only.
test-access-management:
    bun test ./runtime-interactions/access-management.test.ts ./pi-ssh-key/access-management.test.ts ./pi-ssh-key/access-metadata.test.ts ./pi-ssh-key/access-management.integration.test.ts ./pi-sudo/access-management.test.ts

check-access-management: test-access-management
    ./node_modules/.bin/tsc --project runtime-interactions/tsconfig.access-management.json

# SSH grant UI lifetime and isolated real-agent/key lifecycle coverage
test-ssh-key:
    bun test pi-ssh-key/

# Parent-approved SSH capability handover with isolated agents (no live credentials)
test-ssh-inheritance:
    bun test pi-session-tools/ssh-inheritance.test.ts pi-session-tools/backend.test.ts

# Focused agent-prompt contracts (no live services or privileged commands)
test-prompts:
    bun test prompt-metadata.test.ts pi-openui/ pi-kyz/ pi-durable-workflow/ pi-history-search/ pi-ssh-key/access-request.test.ts pi-sudo/registration.test.ts

# List every tool/sub-tool registered by the extensions (naming/nesting audit)
tools:
    bun run tools:list

# CI gate: list tools and exit non-zero on naming/nesting findings
tools-check:
    node scripts/list-tools.mjs --check

# Format code
fmt:
    bun run lint:fix
