import { useRef } from "react";
import { Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/hooks/useLanguage";

interface Props {
  label: string;
  value: string;
  onChange: (value: string) => void;
  maxLength?: number;
}

export function PageFilter({ label, value, onChange, maxLength = 500 }: Props) {
  const { t } = useLanguage();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="relative min-w-40 max-w-xs flex-1">
      <Search aria-hidden className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" />
      <Input ref={input} data-testid="page-filter" className="h-8 px-8 text-sm" value={value}
        maxLength={maxLength} placeholder={label} aria-label={label}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Escape" || !value || event.nativeEvent.isComposing) return;
          event.stopPropagation();
          onChange("");
        }}
      />
      {value && <button type="button" aria-label={t("search.clear")}
        className="absolute right-0 top-0 grid h-8 w-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => { onChange(""); input.current?.focus(); }}>
        <X aria-hidden className="h-4 w-4" />
      </button>}
    </div>
  );
}
