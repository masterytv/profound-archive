import { notFound, permanentRedirect } from "next/navigation";
import { resolveUfoQuestions } from "@/lib/site/ufo-questions";

// profoundufo.com/questions/<slug>. UFO questions have no page of their own;
// each is answered by a blog article (src/lib/site/ufo-questions.ts). Old
// /uap/questions/<slug> links in blog posts and elsewhere land here.
export const dynamic = "force-dynamic";

export default async function UfoQuestionPage({ params }: { params: Promise<{ slug: string }> }) {
    const { slug } = await params;
    const target = (await resolveUfoQuestions([slug]))[slug];
    if (!target) notFound();
    permanentRedirect(target.href);
}
