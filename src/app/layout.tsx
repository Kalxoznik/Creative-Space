import type { Metadata } from "next"
import "./globals.css"

export const metadata: Metadata = {
  title: "Creative Space",
  description: "A local kanban board where you, an Architect agent and a Coder agent work on a project together",
}

// The theme choice (Settings → Workspace) lives in localStorage; put it on <html> before the
// first paint so a pinned theme never flashes the system's one. The key and values match
// THEME_KEY in kanban-app.tsx; anything else means "follow the system".
const themeScript =
  '(function(){try{var t=localStorage.getItem("cw.theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}})()'

// The system font: SF Pro on the Mac the app runs on, with Inter and the platform's own
// sans-serif behind it (`--font-sans` in globals.css). Nothing is downloaded at build time.
export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en" className="h-full" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-full font-sans antialiased">{children}</body>
    </html>
  )
}
