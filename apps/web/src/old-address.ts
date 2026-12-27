/** Nexus serves this interface under `/old/`. Development servers and browser tests open it at its former addresses. */
export function oldAddress(address: string): string {
  if (typeof location === "undefined" || !location.pathname?.startsWith("/old/")) return address;
  if (address.startsWith("/nexus/")) return `/old/${address.slice("/nexus/".length)}`;
  return /^\/story(?:[/?#]|$)/u.test(address) ? `/old${address}` : address;
}

/** The links in the HTML files name the former addresses. */
export function keepLinksInOldInterface(root: ParentNode = document): void {
  for (const link of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const address = link.getAttribute("href")!, target = oldAddress(address);
    if (target !== address) link.setAttribute("href", target);
  }
}
