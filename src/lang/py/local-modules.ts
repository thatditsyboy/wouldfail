/**
 * Repository files that shadow the standard typing modules (PE-28 as amended). An import of
 * `typing`, `typing_extensions` or `collections.abc` cannot swap the project's own code, so it
 * counts as type-only, unless the repository has a top-level module of that name.
 */
const TYPING_MODULES = ["collections", "typing", "typing_extensions"] as const;

/**
 * The typing modules some file in `paths` may shadow. A file is a top-level module only in a
 * folder that is not itself a package (`pkg/typing.py` beside `pkg/__init__.py` is `pkg.typing`).
 */
export function shadowedTyping(paths: readonly string[]): string[] {
  const all = new Set(paths);
  const topLevel = (dir: string) => dir === "" || !all.has(`${dir}__init__.py`);
  return TYPING_MODULES.filter((name) =>
    paths.some((path) =>
      [`${name}.py`, `${name}/__init__.py`].some(
        (file) =>
          (path === file || path.endsWith(`/${file}`)) &&
          topLevel(path.slice(0, path.length - file.length)),
      ),
    ),
  );
}
