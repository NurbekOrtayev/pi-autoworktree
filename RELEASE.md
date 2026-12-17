# Release checklist

Beta releases use the npm `beta` dist-tag, never `latest`. Do not publish development snapshots.

1. Confirm the active GitHub and npm identities, the repository URL, the package name and release permissions.
2. Review all tracked files, package contents, license, changelog, version, lockfile and README. Confirm the public archive matches the package test allowlist.
3. From a clean checkout run `npm ci --ignore-scripts` and `npm run check` on both macOS and Linux. The package check unpacks an actual tarball outside the repository and exercises the entry point with Pi RPC.
4. Repeat the package check with the optional Swift and Pi integration variables documented in README. Exercise both extension load orders. Verify interactive status, cleanup cancellation, and a trusted sample project's build before claiming application-level compatibility.
5. Inspect `npm pack --dry-run` and the final tarball. Keep machine-local tools, project fixtures and session records out of the release. Rebuild and retest after any metadata or code changes.
6. Only with publication approval: create the reviewed Git release, publish the matching tarball, check the npm integrity digest and smoke-test installation from the registry in an isolated Pi home.
