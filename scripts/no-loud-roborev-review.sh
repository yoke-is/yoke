#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse `roborev review` without --quiet.
# Without it roborev first installs its own post-commit hook wherever core.hooksPath points. On a
# Mac where that is one folder for every checkout, one agent's review rewrites everyone's hook.
# Best-effort text matching, not a sandbox: heredoc bodies, comments and quoted text of more than
# one word are dropped first, so naming the command isn't running it, while a $(...) or `...` inside
# double quotes is still read. It doesn't see roborev run from a script, a variable, `bash -c`,
# eval or a heredoc fed to a shell, and $'...' or an escaped quote outside quotes can confuse it.
set -uo pipefail
for tool in jq perl; do
  command -v $tool >/dev/null || { echo "no-loud-roborev-review: $tool not found, so roborev commands are not checked" >&2; exit 0; }
done
cmd=$(jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
[[ $cmd == *roborev* ]] || exit 0

perl -0777 -e '
  my $quoted = qr/
    (?<double> " (?: [^"\\\$`] | \\. | (?&subst) | `[^`]*` | \$ )* " )
    | \047 (?<single> [^\047]* ) \047
    (?(DEFINE) (?<subst> \$ (?&parens) )
               (?<parens> \( (?: [^()"\047\\] | \\. | \047[^\047]*\047 | (?&double) | (?&parens) )* \) ))
  /xs;
  my @inner;  # commands substituted inside double quotes, still to be read
  # What a quoted string leaves behind: itself when it is one word, such as a path.
  sub word { my $w = shift; $w =~ /^[^\s;&|()`]+$/ ? $w : "QUOTED" }
  sub double {
    my $body = substr($_[0], 1, -1);
    while ($body =~ /\$(\((?:[^()]|(?1))*\))|`([^`]*)`/g) { push @inner, $2 // substr($1, 1, -1) }
    return word($body);
  }
  sub unquoted {
    my $t = $_[0];
    $t =~ s/$quoted|(?:^|(?<=[\s;&|(]))#[^\n]*/
      defined $+{double} ? double($+{double}) : defined $+{single} ? word($+{single}) : ""/gme;
    return $t;
  }
  my $text = <STDIN>;
  $text =~ s/\\\n/ /g;
  # Heredoc bodies out (not a <<< here-string); the rest of the line that opens one stays.
  1 while $text =~ s/(?<!<)<<(?!<)-?[ \t]*(["\047]?)([A-Za-z_]\w*)\1([^\n]*)\n(?:.*?\n)??[ \t]*\2(?=\n|\z)/$3/s;
  $text = unquoted($text);
  $text .= "\n" . unquoted(shift @inner) while @inner;
  $text =~ s/\d*>&\d+|&>>?//g;
  for my $one (split /[;&|()`\n]/, $text) {
    next unless $one =~ m{(?:^|[\s/])roborev(?:\s+(?:-v|--verbose|--server(?:=|\s+)\S+))*\s+review(?=\s|$)(.*)}s;
    exit 2 unless "$1 " =~ /\s(?:--quiet(?:=true)?|-v?qv?|--help|-h)\s/;
  }
' <<<"$cmd"
[ $? -eq 2 ] || exit 0
printf '%s\n' "Refused: roborev review without --quiet reinstalls the post-commit hook that every checkout on this Mac shares." \
  'Ask with: bash $KITCHEN_NOTES/roborev-jobs.sh --review SHA (it asks only when the commit has no review yet),' \
  "or without that script: roborev review --quiet SHA" >&2
exit 2
