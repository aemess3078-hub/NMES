import bcrypt from 'bcryptjs'

const SALT_ROUNDS = 12

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS)
}

export async function verifyPassword(
  password: string,
  passwordHash: string,
): Promise<boolean> {
  return bcrypt.compare(password, passwordHash)
}

const PASSWORD_STRENGTH_RE =
  /^(?=.*[A-Za-z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]).{8,}$/

export function validatePassword(password: string): string | null {
  if (password.length < 8) return "비밀번호는 8자 이상이어야 합니다."
  if (!PASSWORD_STRENGTH_RE.test(password))
    return "비밀번호는 영문, 숫자, 특수문자를 모두 포함해야 합니다."
  return null
}

// 임시 비밀번호는 암호학적으로 안전한 난수(Web Crypto)로만 만든다. Math.random 으로 대체하지 않는다(S-09).
// 이 모듈은 클라이언트 번들에도 포함되므로 Node 'crypto' 대신 표준 Web Crypto 를 사용한다.
function secureRandomInt(maxExclusive: number): number {
  const webCrypto = (globalThis as { crypto?: Crypto }).crypto
  if (!webCrypto?.getRandomValues) {
    throw new Error("Secure random number generator is not available")
  }
  // 편향 없는 선택: 한도의 배수 밖 값은 버리고 다시 뽑는다.
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive
  const buffer = new Uint32Array(1)
  do {
    webCrypto.getRandomValues(buffer)
  } while (buffer[0] >= limit)
  return buffer[0] % maxExclusive
}

const TEMP_LOWER = "abcdefghijkmnopqrstuvwxyz" // l 제외
const TEMP_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ" // I, O 제외
const TEMP_DIGITS = "23456789" // 0, 1 제외
const TEMP_SPECIAL = "!@#$%"

function pick(chars: string, count: number): string[] {
  return Array.from({ length: count }, () => chars[secureRandomInt(chars.length)])
}

export function generateTempPassword(): string {
  const chars = [...pick(TEMP_LOWER, 5), ...pick(TEMP_UPPER, 5), ...pick(TEMP_DIGITS, 3), ...pick(TEMP_SPECIAL, 1)]
  // Fisher–Yates (보안 난수)
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = secureRandomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join("")
}
