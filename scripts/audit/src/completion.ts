#!/usr/bin/env node

const SCRIPT = `# music-audit bash completion
# Install (session):    source <(pnpm --dir scripts/audit run --silent completion)
# Install (persistent): pnpm --dir scripts/audit run --silent completion \\
#                         > ~/.local/share/bash-completion/completions/music-audit
# (\`music-utils audit\` is completed by \`music-utils completion bash\`.)

# Paths are left to bash's own completion (as for ls): no candidates here, and
# -o dirnames / -o default make bash complete the word itself, so "Simon\\ " or a
# quoted path works, names with spaces stay whole, and '/' is appended.
_music_audit_dirs() {
  COMPREPLY=()
  compopt -o dirnames
}

_music_audit() {
  local cur prev flag
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  # bash splits on '=' (it's in COMP_WORDBREAKS), so --root=/path gives:
  #   prev="="  cur="/path..."  and the actual flag is two words back.
  if [[ "$prev" == "=" ]]; then
    flag="\${COMP_WORDS[COMP_CWORD-2]}"
  else
    flag="$prev"
  fi

  # Value completions for flags that take a path or token
  case "$flag" in
    --root) _music_audit_dirs; return ;;
    --token) COMPREPLY=(); return ;;
    --view|--log) COMPREPLY=(); compopt -o default; return ;;
  esac

  # Flag completion — offer flags without trailing '=' so nospace isn't needed
  if [[ "$cur" == -* ]]; then
    COMPREPLY=($(compgen -W "--root --token --repair --retag --auto --view --json --log --check-years --no-check-years --no-covers --help --version" -- "$cur"))
    return
  fi

  # Default positional: directory
  _music_audit_dirs
}

complete -F _music_audit music-audit
`;

const SUPPORTED = ['bash'] as const;
const shell = process.argv[2];

if (!shell || !SUPPORTED.includes(shell as (typeof SUPPORTED)[number])) {
  process.stderr.write(`Usage: pnpm tsx src/completion.ts <${SUPPORTED.join('|')}>\n`);
  process.stderr.write(`\nInstall (session):    source <(pnpm tsx src/completion.ts bash)\n`);
  process.stderr.write(
    `Install (persistent): pnpm tsx src/completion.ts bash > ~/.local/share/bash-completion/completions/music-audit\n`,
  );
  process.exit(1);
}

process.stdout.write(SCRIPT);
