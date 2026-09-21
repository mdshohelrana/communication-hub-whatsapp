"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { LoginAttempt } = require("../src/login");

// Minimal fake Playwright page: locator(sel).first().isVisible() and
// locator("body").innerText() are all _classifyCheckpoint touches.
function fakePage({ visible = [], bodyText = "" }) {
  return {
    locator(sel) {
      return {
        first() {
          return {
            async isVisible() {
              return visible.some((v) => sel.includes(v));
            },
            async innerText() {
              return sel === "body" ? bodyText : "";
            },
          };
        },
        async innerText() {
          return sel === "body" ? bodyText : "";
        },
      };
    },
  };
}

function attemptWith(page) {
  const a = new LoginAttempt("acc", { userAgent: "x", acceptLang: "en-US", timezone: "UTC" }, console);
  a.page = page;
  return a;
}

test("classifies an Arkose/FunCaptcha checkpoint", async () => {
  const a = attemptWith(fakePage({ visible: ["arkose"], bodyText: "let's do a quick security check" }));
  assert.equal(await a._classifyCheckpoint(), "captcha");
});

test("classifies an in-app approval checkpoint", async () => {
  const a = attemptWith(
    fakePage({ bodyText: "We sent a notification to your devices. Open your LinkedIn app to approve this sign in." }),
  );
  assert.equal(await a._classifyCheckpoint(), "in_app");
});

test("classifies an emailed OTP checkpoint", async () => {
  const a = attemptWith(
    fakePage({ visible: ['input[name="pin"]'], bodyText: "Enter the 6-digit code we emailed you" }),
  );
  assert.equal(await a._classifyCheckpoint(), "otp");
});

test("classifies an authenticator (2fa) checkpoint", async () => {
  const a = attemptWith(
    fakePage({ visible: ['input[name="pin"]'], bodyText: "Enter the code from your authenticator app (two-step verification)" }),
  );
  assert.equal(await a._classifyCheckpoint(), "2fa");
});

test("defaults to otp when the page is ambiguous", async () => {
  const a = attemptWith(fakePage({ bodyText: "please verify your identity" }));
  assert.equal(await a._classifyCheckpoint(), "otp");
});
