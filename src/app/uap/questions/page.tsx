import { permanentRedirect } from "next/navigation";

// profoundufo.com/questions: UFO questions are answered in the blog.
export default function UfoQuestionsIndex() {
    permanentRedirect("/blog");
}
