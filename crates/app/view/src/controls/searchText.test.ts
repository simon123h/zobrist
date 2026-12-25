import { expect, test } from "vitest";
import { playerSearch, searchText } from "./searchText";

test("accents and special letters become the plain letters that players type", () => {
  for (const [name, plain] of [
    ["Müller, Jörg", "muller, jorg"],
    ["Mu\u0308ller, Eva", "muller, eva"],
    ["Sørensen, Bjørn", "sorensen, bjorn"],
    ["Łukasz Żółć", "lukasz zolc"],
    ["Đorđe Šarić", "dorde saric"],
    ["José Peña", "jose pena"],
    ["Þór Guðmundsson", "thor gudmundsson"],
    ["Ağrı Işık", "agri isik"],
    ["İpek Şahin", "ipek sahin"],
    ["Nguyễn Đức", "nguyen duc"],
    ["WEIẞ, Cæsar", "weiss, caesar"],
    ["Český Œuvre", "cesky oeuvre"],
    ["Карпов, Андрей", "карпов, андреи"],
    ["ΠΑΠΑΣ", "παπασ"],
    ["Παπάς", "παπασ"],
    ["مُحَمَّد", "محمد"],
    ["דָּוִד", "דוד"],
  ] as const)
    expect(searchText(name)).toBe(plain);
});

test("a player is found whatever the order of the words", () => {
  for (const [typed, name, found] of [
    ["yilmaz isil", "Yılmaz, Işıl", true],
    ["isil yilmaz", "Yılmaz, Işıl", true],
    ["Işıl,Yılmaz", "Yılmaz, Işıl", true],
    ["  isil   yil ", "Yılmaz, Işıl", true],
    ["m. carlsen", "Carlsen, Magnus", true],
    ["m carlsen", "Carlsen, Tom", false],
    ["carlsen, m", "Carlsen, Tom", false],
    ["arlsen, t", "Carlsen, Tom", true],
    ["tom arlsen", "Carlsen, Tom", false],
    ["smith s", "Smith, John", false],
    ["s smith", "Smith, John", false],
    ["maxime lagrave", "Vachier-Lagrave, Maxime", true],
    ["li l", "Li, Li", true],
    ["li li li", "Li, Li", false],
    ["-", "Vachier-Lagrave, Maxime", true],
    [", ,", "Li, Li", false],
    ["", "Li, Li", true],
  ] as const)
    expect(playerSearch(typed)(name), `${typed} in ${name}`).toBe(found);
});
