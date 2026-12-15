
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronLeft, ChevronRight, SkipForward, Save, Type, UnfoldVertical } from "lucide-react";
import VoiceControls from "./VoiceControls";
import SimpleDropdown from "./ui/simpleDropdown";
import { useEffect, useState} from "react";
import { ModifiedCell,isModified,getValue } from "@/types/cellTypes";
import { useTranslation } from 'react-i18next';
import { useLang } from '@/contexts/LanguageContext';
import { DECIMAL_CHOICES } from '@/lib/sheets/decimals';

interface CellEditorProps {
  currentRowIndex: number;
  currentColumnIndex: number;
  rowChangeCounter: number;
  headers: ModifiedCell[];
  dataRows: ModifiedCell[][];
  headersRowIndex: number;
  currentValue: string;
  isRecording: boolean;
  interimTranscript?: string;
  isDraft?: boolean;
  isListening?: boolean;
  isProcessing?: boolean;
  canReadBack?: boolean;
  lastHeard?: { text: string; at: number } | null;
  onInputChange: (value: string) => void;
  onChangeToRow: (rowIndex: number) => void;
  onStartRecording: () => Promise<void>;
  onStopRecording: () => Promise<void>;
  hiddenRows?: number[];
  onResetCell: () => void;
  onSaveProgress: () => void;
  onSaveToNewSheet?: () => void;
  onMovePrevious: () => void;
  onSkipCurrent: () => void;
  onRecordValue: () => Promise<void>;
  isFirstCell: boolean;
  isLastCell: boolean;
  /** Decimal places the current column shows (null: not set, undefined: unknown). */
  decimals?: number | null;
  onDecimalsChange?: (decimals: number) => void;
}

const CellEditor = ({
  currentRowIndex,
  currentColumnIndex,
  rowChangeCounter,
  headers,
  dataRows,
  headersRowIndex,
  currentValue,
  isRecording,
  interimTranscript,
  isDraft,
  isListening,
  isProcessing,
  canReadBack,
  lastHeard,
  onInputChange,
  onChangeToRow,
  onStartRecording,
  onStopRecording,
  onResetCell,
  onSaveProgress,
  hiddenRows,
  onSaveToNewSheet,
  onMovePrevious,
  onSkipCurrent,
  onRecordValue,
  isFirstCell,
  isLastCell,
  decimals,
  onDecimalsChange,
}: CellEditorProps) => {
  try
  {
    const { t } = useTranslation();
    const { dir } = useLang();
    const isCurrentCellModified = isModified(dataRows[currentRowIndex][currentColumnIndex]);
    const [optionsHamama, setOptionsHamama] = useState([]);
    const [currentHamama, setCurrentHamama] = useState(null);
    const [optionsMagof, setOptionsMagof] = useState([]);
    const [currentMagof, setCurrentMagof] = useState(null);
    const [optionsGidul, setOptionsGidul] = useState([]);
    const [dropDownValueOfHamama, setDropDownHamama] = useState(null);
    const [dropDownValueOfMagof, setDropDownMagof] = useState(null);
    const [dropDownValueOfGidul, setDropDownGidul] = useState(null);

    const isHiddenRow = (i: number) => hiddenRows?.includes(i) ?? false;

    const handleChangedRow = () => {
      let curHam = getValue(dataRows[currentRowIndex][0]).trim();
      let curMag = getValue(dataRows[currentRowIndex][1]).trim();
      let curGid = getValue(dataRows[currentRowIndex][3]);
      setDropDownHamama(curHam);
      setDropDownMagof(curMag);
      setDropDownGidul(curGid);
      setCurrentHamama(null);
      setCurrentMagof(null);

      while (optionsMagof.length != 0)
        optionsMagof.pop();

      while (optionsGidul.length != 0)
        optionsGidul.pop();


      for (let i = headersRowIndex; i < dataRows.length; i++)
      {
        if (!isHiddenRow(i) && dataRows[i][0] != null && getValue(dataRows[i][0]).trim() == curHam && dataRows[i][1] != null && !optionsMagof.includes(getValue(dataRows[i][1]).trim()))
          optionsMagof.push(getValue(dataRows[i][1]).trim());
      }
      setOptionsMagof([...optionsMagof]);

      for (let i = headersRowIndex; i < dataRows.length; i++)
      {
        if (!isHiddenRow(i) && dataRows[i][0] != null && getValue(dataRows[i][0]).trim() == curHam && dataRows[i][1] != null && getValue(dataRows[i][1]).trim() == curMag)
        {
          optionsGidul.push(getValue(dataRows[i][3]));
        }
      }
      setOptionsGidul([...optionsGidul]);
    };

    const handleSelectHamama = (selectedValue) => {
      while (optionsMagof.length != 0)
        optionsMagof.pop();

      for (let i = headersRowIndex; i < dataRows.length; i++)
      {
        if (!isHiddenRow(i) && dataRows[i][0] != null && getValue(dataRows[i][0]).trim() == selectedValue.trim() && dataRows[i][1] != null && !optionsMagof.includes(getValue(dataRows[i][1]).trim()))
        {
          optionsMagof.push(getValue(dataRows[i][1]).trim());
        }
      }
      setOptionsMagof([...optionsMagof]);
      setCurrentHamama(selectedValue);
      setDropDownHamama(selectedValue);
    };

    const handleSelectMagof = (selectedValue) => {
      while (optionsGidul.length != 0)
        optionsGidul.pop();

      for (let i = headersRowIndex; i < dataRows.length; i++)
      {
        if (!isHiddenRow(i) && dataRows[i][0] != null && getValue(dataRows[i][0]).trim() == dropDownValueOfHamama.trim() && dataRows[i][1] != null && getValue(dataRows[i][1]).trim() == selectedValue.trim())
        {
          optionsGidul.push(getValue(dataRows[i][3]));
        }
      }
      setOptionsGidul([...optionsGidul]);
      setCurrentMagof(selectedValue);
      setDropDownMagof(selectedValue);
      if (selectedValue == currentMagof)
      {
        if (optionsGidul.length != 0)
        {
          handleSelectGidul(optionsGidul[0]);
        }
      }
    };

    const handleSelectGidul = (selectedValue) => {
      for (let i = headersRowIndex; i < dataRows.length; i++)
      {
        if (!isHiddenRow(i) && dataRows[i][0] != null && getValue(dataRows[i][0]).trim() == dropDownValueOfHamama.trim() && getValue(dataRows[i][1]).trim() == dropDownValueOfMagof.trim() && getValue(dataRows[i][3]).trim() == selectedValue)
        {
          onChangeToRow(i);
          break;
        }
      }
      setDropDownGidul(selectedValue);
    };

    useEffect (() => {
      if (currentHamama == null)
        return;

      if (optionsMagof.length != 0)
      {
        handleSelectMagof(optionsMagof[0]);
      }
    }, [currentHamama]);

    useEffect (() => {
      if (currentMagof == null)
        return;

      if (optionsGidul.length != 0)
      {
        handleSelectGidul(optionsGidul[0]);
      }
    }, [currentMagof]);

    useEffect (() => {
      setOptionsHamama([]);
      setCurrentHamama(null);
      setOptionsMagof([]);
      setCurrentMagof(null);
      setOptionsGidul([]);
      setDropDownHamama(null);
      setDropDownMagof(null);
      setDropDownGidul(null);

      const newOptionsHamama = [];
      for (let i = headersRowIndex; i < dataRows.length; i++)
      {
        if (!isHiddenRow(i) && dataRows[i][0] != null && getValue(dataRows[i][0]) != "" && !newOptionsHamama.includes(getValue(dataRows[i][0]).trim()))
        {
          newOptionsHamama.push(getValue(dataRows[i][0]).trim());
        }
      }
      setOptionsHamama(newOptionsHamama);

      handleChangedRow();
    }, [dataRows]);

    useEffect (() => {
      handleChangedRow();
    }, [rowChangeCounter]);

    return (
      <div className="bg-card border-2 border-border rounded-xl p-4 shadow-lg">
        {/* Header Section */}
        <div className="mb-4">
          <div className="flex flex-col space-y-3">
            <h3 className="text-lg font-semibold text-foreground">
              {getValue(headers[currentColumnIndex])}
              {isCurrentCellModified &&
                <span className="ml-2 text-sm text-green-600"> {t('editor.edited')}</span>
              }
            </h3>

            {/* Decimal places shown in this column (stored in the sheet) */}
            {onDecimalsChange && (
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm text-muted-foreground">{t('editor.decimals')}</span>
                <div className="flex gap-1" role="group" aria-label={t('editor.decimals')}>
                  {DECIMAL_CHOICES.map(n => (
                    <Button
                      key={n}
                      type="button"
                      size="sm"
                      variant={decimals === n ? 'default' : 'outline'}
                      aria-pressed={decimals === n}
                      className="h-8 w-9 px-0"
                      onClick={() => onDecimalsChange(n)}
                    >
                      {n}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {/* Dropdown Controls */}
            <div className="grid grid-cols-1 gap-3">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-muted-foreground min-w-[60px]">{t('editor.greenhouse')}</span>
                <SimpleDropdown options={optionsHamama} value={dropDownValueOfHamama} onSelect={handleSelectHamama} />
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-muted-foreground min-w-[60px]">{t('editor.valve')}</span>
                <SimpleDropdown options={optionsMagof} value={dropDownValueOfMagof} onSelect={handleSelectMagof} />
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-muted-foreground min-w-[60px]">{t('editor.crop')}</span>
                <SimpleDropdown options={optionsGidul} value={dropDownValueOfGidul} onSelect={handleSelectGidul} />
              </div>
            </div>
          </div>

          {/* Top Action Buttons */}
          <div className="mt-4 space-y-2">
            <div className="flex">
              <Button
                onClick={onResetCell}
                variant="outline"
                size="sm"
                disabled={!isCurrentCellModified}
                className="h-9 text-sm"
              >
                {t('editor.delete')}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={onMovePrevious}
              disabled={isFirstCell}
              variant="outline"
              className="h-9 px-4 text-sm"
            >
              <ChevronLeft className="mr-2 h-4 w-4" />
              {t('editor.back')}
            </Button>
            <Button
              onClick={onSkipCurrent}
              disabled={isLastCell}
              variant="outline"
              className="text-orange-600 border-orange-300 hover:bg-orange-50 h-9 px-4 text-sm"
            >
              <SkipForward className="mr-2 h-4 w-4" />
              {t('editor.skip')}
            </Button>
            <Button
              onClick={onRecordValue}
              disabled={isLastCell}
              className="bg-green-600 hover:bg-green-700 text-white h-9 px-4 text-sm"
            >
              <Type className="mr-2 h-4 w-4" />
              {t('editor.save')}
            </Button>
          </div>
        </div>
        {/* Input Section */}
        <div className="mb-4">
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-2">
              {t('editor.valueLabel')}
            </label>
            <Input
              value={currentValue}
              onChange={(e) => onInputChange(e.target.value)}
              onInput={(e)=> onInputChange((e.target as HTMLInputElement).value)}
              placeholder={
                getValue(dataRows[currentRowIndex][currentColumnIndex])
              }
              className="text-base p-3 h-11"
              autoFocus
            />
          </div>
        </div>

        {/* Voice Recording Controls */}
        <div className="mb-4">
          <VoiceControls
            isRecording={isRecording}
            interimTranscript={interimTranscript}
            isDraft={isDraft}
            isListening={isListening}
            isProcessing={isProcessing}
            canReadBack={canReadBack}
            lastHeard={lastHeard}
            onStartRecording={onStartRecording}
            onStopRecording={onStopRecording}
          />
        </div>
      </div>
    );
  }
  catch (error) {
    const { t } = useTranslation();
    const { dir } = useLang();
    return <div dir={dir}>{t('editor.unsupportedFormat')}</div>;
  }
};

export default CellEditor;
