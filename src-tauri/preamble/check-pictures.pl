# Checks the pictures in a reply before it is sent: perl ~/.yoke/check-pictures.pl FILE
# Yoke writes this file; edits to it are replaced. Exit 0: every picture can be shown. Exit 1: what to fix.
use strict;
use warnings;
use JSON::PP;
use MIME::Base64;

my $file = shift // die "usage: perl check-pictures.pl FILE\n";
open(my $in, '<', $file) or die "Can't read $file: $!\n";
my ($open, $page, $said, $first, @labels, @wrong) = (undef, undef, 0);
while (my $line = <$in>) {
    $line =~ s/^\s+|\s+$//g;
    if (defined $open) {
        if (index($line, $open) != 0) { $page .= $line if defined $page; next }
        if (defined $page && draws($page)) { $first //= $said; push @labels, 'a page preview' }
        ($open, $page) = ();
        next;
    }
    if ($line =~ /^(`{3,}|~{3,})\s*(.*)/) { ($open, $page) = ($1, $2 eq 'preview' ? '' : undef); next }
    (my $plain = $line) =~ s/`[^`]*`//g;
    if ($plain =~ /^(.*?)\]\(data:image/ && $line !~ /^(?:> )?!\[[^\]]*\]\([^)]*\)$/) {
        my $before = $1;
        my $label = $before =~ /.*!\[(.*)/ || $before =~ /.*\[(.*)/ ? $1 : '';
        $first //= $said;
        push @labels, $label;
        push @wrong, "Line $. (" . ($label || 'no label') . "): Yoke can't read it as a picture. Write it alone on one line, not in a table, as ![Label](data:...) with no ] in the label.";
        next;
    }
    if ($line !~ /^!\[([^\]]*)\]\((.*)\)$/) { $said++ if $line =~ /\S/ && $line !~ /^<!--/; next }
    my ($label, $target) = ($1, $2);
    $first //= $said;
    push @labels, $label;
    my $why = flaw($target);
    $why = "its label doesn't say concept or actual. Add the one it is" if !$why && $label !~ /\b(concept|actual)\b/i;
    push @wrong, "Line $. (" . ($label || 'no label') . "): $why." if $why;
}
push @wrong, 'No picture. Put one on its own line: ![Label (concept)](data:image/png;base64,BASE64_BYTES)' unless @labels;
push @wrong, 'The first picture comes late. Put it at the top, before the explanation.' if @labels && $first > 3;
if (@wrong) { print "$_\n" for @wrong; exit 1 }
print scalar(@labels), " readable: ", join('; ', @labels), ". Not sent yet: Yoke shows the reply once you rename it.\n";

# Whether Yoke can draw this page preview. Its still is left out, as decoding megabytes is slow.
sub draws {
    my $json = shift;
    $json =~ s{"data:image[^"]*"}{""}g;
    my $page = eval { JSON::PP->new->decode($json) };
    return ref $page eq 'HASH' && ($page->{url} // '') =~ m{^https?://[^/]};
}

# Why Yoke couldn't show a picture, or nothing.
sub flaw {
    my $url = shift;
    return "it is an address or path. Embed the picture's bytes instead" if $url !~ /^data:/;
    $url =~ m{^data:image/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+)={0,2}$}
        or return 'it is not base64 PNG, JPEG, GIF or WebP on one line. Encode it again';
    my ($kind, $body) = ($1, $2);
    return 'it is over 6 MiB encoded. Make it smaller' if length($url) > 6 * 1024 * 1024;
    my $bytes = length($body) % 4 == 1 ? '' : decode_base64($body . '=' x (-length($body) % 4));
    my %starts = (png => qr/^\x89PNG/, jpeg => qr/^\xff\xd8/, gif => qr/^GIF8/, webp => qr/^RIFF....WEBP/s);
    return "its bytes aren't a $kind picture. Encode the file again" if $bytes !~ $starts{$kind};
    my $whole = $kind eq 'png'  ? index($bytes, 'IEND') >= 0
              : $kind eq 'jpeg' ? index($bytes, "\xff\xd9") >= 0
              : $kind eq 'gif'  ? $bytes =~ /\x3b\0*\z/
              :                   length($bytes) >= 8 + unpack('V', substr($bytes, 4, 4));
    return $whole ? '' : 'it is cut short. Encode the whole file again';
}
