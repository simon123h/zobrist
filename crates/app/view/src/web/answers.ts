import type { DesktopRequest } from "../generated/DesktopRequest";
import type { Response } from "../generated/Response";

type Type = DesktopRequest["type"];
type Request<Asked extends Type> = Extract<DesktopRequest, { type: Asked }>;
type Answer<Asked extends Type> = Extract<Response, { type: Asked }>;

/** What the web app answers itself, by the request. The answers have the types of the desktop app. */
export type Answers = {
  [Asked in Type]?: (
    request: Request<Asked>,
  ) => Answer<Asked> | Promise<Answer<Asked>>;
};

let signedIn: Answers = {};

/** Answers these requests until the player signs out. A later sign-in replaces them. */
export function answerWhileSignedIn(answers: Answers) {
  signedIn = answers;
  return () => {
    if (signedIn === answers) signedIn = {};
  };
}

/** Answers one request from the answers of the page, or else from those of the signed-in player. */
export async function answer<Asked extends Type>(
  page: Answers,
  request: Request<Asked>,
): Promise<Answer<Asked>> {
  const type: Asked = request.type;
  const found = page[type] ?? signedIn[type];
  if (!found) throw new Error(`The web app cannot answer ${type}.`);
  return found(request);
}

/** Whether the page or the signed-in player has an answer to this request. */
export function answers(page: Answers, type: Type) {
  return type in page || type in signedIn;
}
