import { listLanguagePacks, loadLanguagePack } from "@/lib/languages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code")?.trim();

  if (code) {
    const pack = loadLanguagePack(code);
    if (!pack) {
      return Response.json({ error: `未找到语言包: ${code}` }, { status: 404 });
    }
    return Response.json(pack);
  }

  return Response.json({ languages: listLanguagePacks() });
}
