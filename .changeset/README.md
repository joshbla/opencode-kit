# Changesets

Each Markdown file in this folder describes a change that has not been released yet. Add one with every change that affects a published package:

```sh
npm run changeset
```

The release workflow collects these files in a "Version Packages" pull request. Merging it updates versions and changelogs, then publishes the compiled packages to npm.

The first release must include a changeset for every package, because the packages depend on exact versions of each other.

See the [Changesets documentation](https://github.com/changesets/changesets) for details.
