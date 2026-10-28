// JSON inside an HTML script element must escape the opening angle bracket so
// untrusted catalogue text cannot terminate the element with `</script>`.
// JSON.parse still reconstructs the original value from the Unicode escape.
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}
