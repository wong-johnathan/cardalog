// Foundation-only HTTP smoke; not browser, SEO or domain acceptance.
const response = await fetch("http://127.0.0.1:3001");
const html = await response.text();
const checks = {
  status: response.status,
  foundation_content: html.includes("Application foundation"),
  noindex: html.includes("noindex"),
  powered_by_absent: !response.headers.has("x-powered-by"),
};
console.log(JSON.stringify(checks));
if (checks.status !== 200 || !checks.foundation_content || !checks.noindex || !checks.powered_by_absent) process.exitCode = 1;
