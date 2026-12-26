/**
 * What wouldfail's vitest reporter prints when it could not write its record that the module cache
 * was off (WF-E331, src/runners/module-cache.ts). The spawn port looks for it in all of a child's
 * output, because the kept tail can lose it. A test that prints it only stops its own run.
 */
export const CACHE_RECORD_LOST = "wouldfail: the module cache record could not be written";
