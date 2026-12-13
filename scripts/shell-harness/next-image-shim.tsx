// Harness stand-in for next/image: a plain <img>.
import * as React from "react";
export default function Image({ src, alt, fill, ...rest }: any) {
  return <img src={typeof src === "string" ? src : src?.src} alt={alt ?? ""} {...rest} />;
}
