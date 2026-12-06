"use client";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";

/** A filter button that opens a list of options. The menu stays open while the person selects. */
export function MultiSelectFilter(props: {
  label: string;
  options: readonly string[];
  selected: string[];
  optionLabel?: (value: string) => string;
  onToggle: (value: string) => void;
}) {
  const count = props.selected.length;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="h-10 sm:h-8">
          {props.label}
          {count > 0 ? ` (${count})` : ""}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        {props.options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option}
            checked={props.selected.includes(option)}
            onCheckedChange={() => props.onToggle(option)}
            onSelect={(event) => event.preventDefault()}
          >
            {props.optionLabel ? props.optionLabel(option) : option}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
