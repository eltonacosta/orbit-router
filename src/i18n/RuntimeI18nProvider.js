"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { initRuntimeI18n, reloadTranslations } from "./runtime";

export function RuntimeI18nProvider({ children }) {
  const pathname = usePathname();
  const lastPathRef = useRef(pathname);

  useEffect(() => {
    void initRuntimeI18n();
  }, []);

  useEffect(() => {
    if (!pathname || lastPathRef.current === pathname) return;
    lastPathRef.current = pathname;

    let raf2;
    // Double RAF to ensure React has committed changes to DOM
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        void reloadTranslations();
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== undefined) cancelAnimationFrame(raf2);
    };
  }, [pathname]);

  return <>{children}</>;
}
