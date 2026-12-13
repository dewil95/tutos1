import type { Metadata } from "next";
import type { ReactNode } from "react";
import { currentUser, signOutUrl } from "@/server/auth";
import { emailDryRun } from "@/server/env";
import { CommandPalette } from "./CommandPalette";
import { NavLinks } from "./NavLinks";
import "./globals.css";

export const metadata: Metadata = {
  title: "Ascend CRM",
  description: "Deal tracking and one-click lender submissions for Ascend Fund",
};

async function signedInUser() {
  try {
    return await currentUser();
  } catch {
    return null; // database or sign-in not set up yet: render pages without the shell
  }
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = await signedInUser();
  const dryRun = emailDryRun();
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap"
        />
      </head>
      <body>
        {user ? (
          <div className="shell">
            <aside className="sidebar">
              <a className="brand" href="/">
                <span className="brand-mark">A</span>
                <span className="brand-name">
                  Ascend CRM
                  <small>Ascend Fund</small>
                </span>
              </a>
              <CommandPalette />
              <NavLinks />
              <div className="sidebar-foot">
                <span
                  className={`mode ${dryRun ? "" : "live"}`}
                  title={
                    dryRun
                      ? "MCA_EMAIL_DRY_RUN is on: emails go to the timeline"
                      : "Emails are sent"
                  }
                >
                  {dryRun ? "Test mode" : "Live sending"}
                </span>
                <span>{user.name}</span>
                <a href={signOutUrl()} className="link">
                  Sign out
                </a>
              </div>
            </aside>
            <main className="content">{children}</main>
          </div>
        ) : (
          <main className="content">{children}</main>
        )}
      </body>
    </html>
  );
}
