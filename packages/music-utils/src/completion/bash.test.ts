import { generateBash } from './bash';

describe('generateBash', () => {
  const script = generateBash();

  it('prefixes with an install-instructions header', () => {
    expect(script).toMatch(/^# music-utils bash completion/);
    expect(script).toContain('source <(music-utils completion bash)');
    expect(script).toContain('completion bash > ~/.local/share/bash-completion/completions/music-utils');
    expect(script).toContain('ln -sf music-utils ~/.local/share/bash-completion/completions/mu');
  });

  it('registers _mu for both mu and music-utils', () => {
    expect(script).toContain('complete -F _mu mu');
    expect(script).toContain('complete -F _mu music-utils');
  });

  it('no longer registers the pre-2.0 music-utils-* commands', () => {
    expect(script).not.toMatch(/complete -F \S+ music-utils-/);
  });

  it('completes top-level commands at COMP_CWORD=1', () => {
    expect(script).toContain('compgen -W "rip tag cover sync similarities audit completion help version"');
  });

  it('completes tag subcommands', () => {
    expect(script).toContain('compgen -W "album tracks bulk"');
  });

  it('completes cover subcommands', () => {
    expect(script).toContain('compgen -W "album bulk"');
  });

  it('completes audit subcommands', () => {
    expect(script).toContain('compgen -W "repair retag"');
  });

  it('offers subcommands only when the second word is not a flag', () => {
    expect(script).toContain('if [[ $COMP_CWORD -eq 2 && "$cur" != -* ]]; then');
  });

  it('completes audit flags, including the year check, --auto and --no-covers', () => {
    expect(script).toContain(
      '--root --token --repair --retag --auto --view --json --log --check-years --no-check-years --no-covers --help',
    );
  });

  it('reads the flag before "=" for --root=<path>', () => {
    expect(script).toContain('[[ "$prev" == "=" ]] && prev="${COMP_WORDS[COMP_CWORD-2]}"');
  });

  it('completes flags for rip and similarities', () => {
    expect(script).toContain('compgen -W "--releaseId -r --disc -d"');
    expect(script).toContain('-A --dirA -B --dirB -T --threshold -f --fileName -I --ignore -Q --quiet');
  });

  it("leaves paths to bash's own completion, so escaped spaces and quotes work as for ls", () => {
    expect(script).toMatch(/_mu_dirs\(\) \{\s+COMPREPLY=\(\)\s+compopt -o dirnames/);
    expect(script).toMatch(/_mu_files\(\) \{\s+COMPREPLY=\(\)\s+compopt -o default/);
    expect(script).not.toContain('compgen -d');
    expect(script).not.toContain('compgen -f');
  });

  it('sets up file completion for file-taking flags', () => {
    expect(script).toContain('-f|--fileName) _mu_files');
    expect(script).toContain('--view|--log) _mu_files');
  });

  it('sets up directory completion for dir-taking flags', () => {
    expect(script).toContain('-a|--album) _mu_dirs');
    expect(script).toContain('-A|--dirA|-B|--dirB) _mu_dirs');
    expect(script).toContain('--root) _mu_dirs');
  });

  it('emits positional directory completion for bulk subcommands', () => {
    expect(script).toMatch(/bulk\)\s+_mu_dirs ;;/);
  });
});
