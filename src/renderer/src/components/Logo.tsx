import logoUrl from '../assets/logo.png'

/** The app's logo. It is decoration next to the app's name, so screen readers skip it. */
export function Logo({ height }: { height: number }) {
  return <img className="logo" src={logoUrl} alt="" height={height} draggable={false} />
}
