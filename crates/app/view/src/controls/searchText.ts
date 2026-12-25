// Unicode does not take these letters apart. Greek writes the last one differently at the end of
// a word.
const plainLetters: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  þ: "th",
  ø: "o",
  ɔ: "o",
  ł: "l",
  đ: "d",
  ð: "d",
  ɖ: "d",
  ɗ: "d",
  ħ: "h",
  ŧ: "t",
  ı: "i",
  ŋ: "n",
  ə: "e",
  ɛ: "e",
  ɓ: "b",
  ǥ: "g",
  ɣ: "g",
  ƙ: "k",
  ƴ: "y",
  ς: "σ",
};
const specialLetter = new RegExp(
  `[${Object.keys(plainLetters).join("")}]`,
  "g",
);

/**
 * The text in plain lowercase letters, so that a search finds a name typed without its accents.
 * Rust searches databases by the same rule in `crates/store/src/search_text.rs`.
 */
export function searchText(text: string) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(specialLetter, (letter) => plainLetters[letter] ?? letter);
}

const wordsOf = (plain: string) =>
  plain.split(/[^\p{Alphabetic}\p{N}]+/u).filter(Boolean);

/**
 * Finds the names that hold the typed text, and those in which each typed word begins a word of
 * its own, whatever their order and the commas between them.
 */
export function playerSearch(typed: string) {
  const text = searchText(typed);
  // A long word fits no more names than its beginning does, so it chooses first.
  const words = wordsOf(text).toSorted((a, b) => b.length - a.length);
  return (name: string) => {
    const plain = searchText(name);
    if (plain.includes(text)) return true;
    const free = wordsOf(plain);
    return (
      words.length > 0 &&
      words.every((word) => {
        const place = free.findIndex((other) => other.startsWith(word));
        return place >= 0 && free.splice(place, 1).length > 0;
      })
    );
  };
}
