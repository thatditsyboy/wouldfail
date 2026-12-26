# Changesets

Every pull request that changes `src/` or `python/` needs a changeset (quality gate Q13).

```sh
npx changeset
```

Pick the bump (`patch`, `minor`; `major` is not used in 0.x) and write one plain sentence a user would care about.
Breaking changes in 0.x bump the minor and start with `Breaking:`.

CI runs `npm run check:changeset -- --base origin/main` on every pull request.
