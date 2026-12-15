import { expect, test } from "@playwright/test";
import { serverOnly } from "./helpers.ts";

test("/trust shows the server fingerprint, the three downloads and the steps per device", async ({
  page,
}) => {
  serverOnly();
  await page.goto("/trust");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Trust this server");
  await expect(page.getByTestId("fingerprint")).toContainText(/^sha256:/);
  const download = page.getByRole("link", { name: "Download CA certificate" });
  await expect(download).toHaveAttribute("href", "/api/trust/ca.crt");
  await expect(
    page.getByRole("link", { name: "Apple profile (iPhone, iPad, Mac)" }),
  ).toHaveAttribute("href", "/api/trust/lkup-ca.mobileconfig");
  await expect(page.getByRole("link", { name: "Download as .pem" })).toHaveAttribute(
    "href",
    "/api/trust/ca.pem",
  );
  await expect(page.locator("details.fold")).toHaveCount(6);
  await expect(page.locator("details.fold > summary")).toHaveText([
    "Windows",
    "macOS",
    "iPhone and iPad",
    "Android",
    "Linux",
    "Firefox",
  ]);
});

test("the trust downloads (contracts §51): the CA as .crt and .pem, the Apple profile with the CA DER", async ({
  request,
}) => {
  serverOnly();
  const crt = await request.get("/api/trust/ca.crt");
  expect(crt.ok()).toBe(true);
  const pem = await crt.text();
  expect(pem).toContain("-----BEGIN CERTIFICATE-----");
  expect(pem).not.toContain("PRIVATE KEY");

  const asPem = await request.get("/api/trust/ca.pem");
  expect(asPem.ok()).toBe(true);
  expect(asPem.headers()["content-type"]).toContain("application/x-pem-file");
  expect(asPem.headers()["content-disposition"]).toContain('filename="lkup-ca.pem"');
  expect(await asPem.text()).toBe(pem);

  const profile = await request.get("/api/trust/lkup-ca.mobileconfig");
  expect(profile.ok()).toBe(true);
  expect(profile.headers()["content-type"]).toContain("application/x-apple-aspen-config");
  expect(profile.headers()["content-disposition"]).toContain('filename="lkup-ca.mobileconfig"');
  const xml = await profile.text();
  expect(xml).toContain("<string>com.apple.security.root</string>");
  expect(xml).toContain("<string>Configuration</string>");
  const health = (await (await request.get("/api/health")).json()) as { instance_id: string };
  expect(xml).toContain(`<string>net.linekeeper.up.ca.${health.instance_id}</string>`);
  // The <data> is the DER of the same certificate the .crt carries.
  const der = /<data>\n([\s\S]*?)<\/data>/.exec(xml)?.[1]?.replace(/\s+/g, "") ?? "";
  const body = pem
    .replace("-----BEGIN CERTIFICATE-----", "")
    .replace("-----END CERTIFICATE-----", "")
    .replace(/\s+/g, "");
  expect(der).toBe(body);
});
