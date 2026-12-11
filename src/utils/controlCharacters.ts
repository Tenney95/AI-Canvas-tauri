const C0_MAX_CODE = 0x1f;

export function isC0ControlCharacter(character: string): boolean {
  return character.charCodeAt(0) <= C0_MAX_CODE;
}

export function hasC0ControlCharacters(value: string): boolean {
  return Array.from(value).some(isC0ControlCharacter);
}

/** C0、DEL 和 C1 控制字符；显式字符码边界与项目持久化校验保持一致。 */
export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= C0_MAX_CODE || code >= 127 && code <= 159;
  });
}
