/** Git remote addresses: what may be told to others, and which ones mean the same repository. */

/** Without a password or token. `git@` and other ssh user names are part of the address and stay. */
export function publicRemote(url: string): string {
  return url
    .trim()
    .replace(/^(https?:\/\/)[^/@]*@/iu, "$1")
    .replace(/^([a-z][a-z0-9+.-]*:\/\/[^/@:]*):[^/@]*@/iu, "$1@");
}

/** Equal for the https and ssh addresses of one repository. */
export function remoteKey(url: string): string {
  const plain = publicRemote(url).replace(/\/+$/u, "").replace(/\.git$/iu, "").replace(/\/+$/u, "");
  const address = /^(?:https?|ssh|git):\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/(.+)$/iu.exec(plain);
  // git@host:path. A drive letter (C:\repo) is one character, a host is longer.
  const short = address === null ? /^(?:[^/@:]+@)?([^/@:]{2,}):(?!\/\/)(.+)$/u.exec(plain) : null;
  const [, host, path] = address ?? short ?? [];
  if (host === undefined || path === undefined) return plain.replace(/^file:\/\//iu, "");
  const name = host.toLowerCase();
  const repo = path.replace(/^\/+/u, "");
  // These treat names as the same in any case; elsewhere case can matter.
  return `${name}/${/^(github|gitlab|bitbucket)\.(com|org)$/u.test(name) ? repo.toLowerCase() : repo}`;
}

/** What git's output says went wrong, in one line. */
export function gitError(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const fatal = lines.map((line) => /^(fatal|error):/iu.test(line)).lastIndexOf(true);
  if (fatal === -1) return lines.at(-1) ?? "git clone failed";
  // Over ssh the reason is in the line before git's own.
  const line = /could not read from remote repository/iu.test(lines[fatal]!) && fatal > 0 ? lines[fatal - 1]! : lines[fatal]!;
  return publicRemote(line);
}
