import type { Metadata } from "next"
import "./globals.css"

export const metadata: Metadata = {
  title: "Creative Space",
  description: "A local kanban board where you, an Architect agent and a Coder agent work on a project together",
}

// The system font: SF Pro on the Mac the app runs on, with Inter and the platform's own
// sans-serif behind it (`--font-sans` in globals.css). Nothing is downloaded at build time.
export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full font-sans antialiased">{children}</body>
    </html>
  )
}
