/**
 * Config discovery (02 §3.2, FR-80, SEC-60). Root only. Data files only:
 * `wouldfail.config.json` (JSONC) or `[tool.wouldfail]` in `pyproject.toml`.
 * An executable config (`wouldfail.config.{js,mjs,cjs,ts,mts,cts}`) is refused with WF-E209
 * and is never read, imported or run. Both data sources present → WF-E205.
 */
import { WouldfailError } from "../core/errors.ts";
import { JsoncError, parseJsonc } from "./jsonc.ts";
import { readPyprojectConfig } from "./toml.ts";

export const JSON_CONFIG = "wouldfail.config.json";
export const PYPROJECT = "pyproject.toml";
export const EXECUTABLE_CONFIGS = Object.freeze(
  ["js", "mjs", "cjs", "ts", "mts", "cts"].map((ext) => `wouldfail.config.${ext}`),
);
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Reads root-level files from one place: the working tree, or a ref (`main:`). */
export interface ConfigReader {
  /** Prefix for messages: `""` for the working tree, `"main:"` for a ref. */
  readonly label: string;
  /** Bytes of a regular file, or `null` when absent. Never follows symlinks out of the repo. */
  read(name: string): Buffer | null;
  exists(name: string): boolean;
}

export interface DiscoveredConfig {
  /** File the config came from (`wouldfail.config.json`, `pyproject.toml`, an explicit path). */
  readonly file: string | null;
  /** Parsed, not yet validated, document. `undefined` when there is no config. */
  readonly raw: unknown;
  /** Message prefix such as `main:wouldfail.config.json`. */
  readonly origin: string;
}

function decode(bytes: Buffer, origin: string): string {
  if (bytes.length > MAX_CONFIG_BYTES) {
    throw new WouldfailError("WF-E206", `${origin}: config file is larger than 1 MiB`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new WouldfailError("WF-E206", `${origin}: config file is not valid UTF-8`);
  }
}

function parseWith(origin: string, parse: () => unknown): unknown {
  try {
    return parse();
  } catch (error: unknown) {
    if (error instanceof JsoncError) {
      throw new WouldfailError(
        "WF-E206",
        `${origin}:${error.line}:${error.column}: ${error.message}`,
      );
    }
    throw error;
  }
}

/** Refuses executable configs before anything else is read (SEC-60, TC-CFG-004). */
export function refuseExecutable(reader: ConfigReader): void {
  const found = EXECUTABLE_CONFIGS.filter((name) => reader.exists(name));
  if (found.length > 0) {
    throw new WouldfailError(
      "WF-E209",
      `executable config is not supported; use wouldfail.config.json (found ${found.map((f) => `${reader.label}${f}`).join(", ")})`,
    );
  }
}

/** Discovers the config at the root of `reader`. */
export function discoverConfig(reader: ConfigReader): DiscoveredConfig {
  refuseExecutable(reader);
  const json = reader.read(JSON_CONFIG);
  const pyBytes = reader.read(PYPROJECT);
  const pyOrigin = `${reader.label}${PYPROJECT}`;
  const py =
    pyBytes === null
      ? { present: false, value: undefined }
      : (parseWith(pyOrigin, () => readPyprojectConfig(decode(pyBytes, pyOrigin))) as ReturnType<
          typeof readPyprojectConfig
        >);
  if (json !== null && py.present) {
    throw new WouldfailError(
      "WF-E205",
      `two config files found: ${reader.label}${JSON_CONFIG} and ${pyOrigin} [tool.wouldfail]`,
    );
  }
  if (json !== null) {
    const origin = `${reader.label}${JSON_CONFIG}`;
    return {
      file: JSON_CONFIG,
      raw: parseWith(origin, () => parseJsonc(decode(json, origin))),
      origin,
    };
  }
  if (py.present) {
    return { file: PYPROJECT, raw: py.value, origin: `${pyOrigin} [tool.wouldfail]` };
  }
  return { file: null, raw: undefined, origin: reader.label };
}

/** Loads an explicit `--config <path>`. TOML files are read as pyproject `[tool.wouldfail]`. */
export function loadExplicitConfig(path: string, bytes: Buffer | null): DiscoveredConfig {
  if (EXECUTABLE_CONFIGS.some((name) => path.endsWith(name.slice("wouldfail.config".length)))) {
    throw new WouldfailError(
      "WF-E209",
      `executable config is not supported; use wouldfail.config.json (got --config ${path})`,
    );
  }
  if (bytes === null) {
    throw new WouldfailError(
      "WF-E206",
      `config file not found: ${path}`,
      "pass `--config <path>` to an existing file",
    );
  }
  const text = decode(bytes, path);
  if (path.endsWith(".toml")) {
    const py = parseWith(path, () => readPyprojectConfig(text)) as ReturnType<
      typeof readPyprojectConfig
    >;
    if (!py.present) {
      throw new WouldfailError("WF-E206", `${path} has no [tool.wouldfail] table`);
    }
    return { file: path, raw: py.value, origin: `${path} [tool.wouldfail]` };
  }
  return { file: path, raw: parseWith(path, () => parseJsonc(text)), origin: path };
}
