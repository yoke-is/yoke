# Checks the pictures in a reply before it is sent: perl ~/.yoke/check-pictures.pl FILE
# Yoke writes this file; edits to it are replaced. Exit 0: every picture can be shown. Exit 1: what to fix.
use strict;
use warnings;
use MIME::Base64;

my $file = shift // die "usage: perl check-pictures.pl FILE\n";
open(my $in, '<', $file) or die "Can't read $file: $!\n";
my ($open, $wrapped, $said, $first, @labels, @wrong) = (undef, 0, 0);
while (my $line = <$in>) {
    $line =~ s/^\s+|\s+$//g;
    if (defined $open) { undef $open if index($line, $open) == 0; next }
    if ($line =~ /^(`{3,}|~{3,})\s*(\w*)/) {
        $open = $1;
        if ($2 eq 'preview') { $first //= $said; push @labels, 'a page preview' }
        next;
    }
    next if $wrapped && $line =~ m{^[A-Za-z0-9+/=]+\)?$};
    $wrapped = 0;
    if ($line !~ /`/ && $line =~ /!\[([^\]]*)\]\(data:image/ && $line !~ /^!\[[^\]]*\]\([^)]*\)?$/) {
        $first //= $said;
        push @labels, $1;
        push @wrong, "Line $. (" . ($1 || 'no label') . "): it shares its line. Put each picture on a line of its own.";
        next;
    }
    if ($line !~ /^!\[([^\]]*)\]\((?:(.*)\)|(data:image.*))$/) { $said++ if $line =~ /\S/ && $line !~ /^<!--/; next }
    my ($label, $target) = ($1, $2 // "$3 ");
    $wrapped = !defined $2;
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
