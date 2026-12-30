/** False for an address no browser opens; `new URL` throws for it (URL.canParse needs a newer Safari than we support). */
export function opens(href: string) {
  try {
    return new URL(href).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * A link whose words somebody else chose. The words can claim anything, so the site it really opens stands next to them,
 * unless they are the address itself. The site is in its own <bdi>: marks in the words cannot turn its letters around.
 */
export function OutsideLink({ href, label, className }: { href: string; label: string; className?: string }) {
  const { hostname, username, password, href: address } = new URL(href);
  // The address as the browser reads it: letters from another script, or %2e, in the site show as the site it opens.
  const words = label.trim() || address;
  // An address like https://known.example@other.example shows one site and opens another.
  const plain = (words === address || words === hostname) && !username && !password;
  return <>
    <a className={className} href={href} title={href} target="_blank" rel="noopener noreferrer nofollow">{words}</a>
    {!plain && <bdi className="link-site" dir="ltr">（{hostname}）</bdi>}
  </>;
}

