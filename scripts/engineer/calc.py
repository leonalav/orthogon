"""Drive an isolated headless Calc process over a local UNO pipe."""

import os
import subprocess
import tempfile
import time
import uuid
from pathlib import Path


def recalculate(data, extension):
    binary = os.environ.get("ENGINEER_SOFFICE") or "soffice"
    try:
        import uno
        from com.sun.star.connection import NoConnectException
    except ImportError as error:
        raise RuntimeError("Install LibreOffice Calc and python3-uno, and use its system Python as ENGINEER_PDF_PYTHON.") from error

    def property_value(name, value):
        prop = uno.createUnoStruct("com.sun.star.beans.PropertyValue")
        prop.Name, prop.Value = name, value
        return prop

    with tempfile.TemporaryDirectory(prefix="engineer-calc-") as folder:
        work = Path(folder)
        source, output = work / ("original." + extension), work / "recalculated.xlsx"
        source.write_bytes(data)
        pipe = f"pipe,name=orthogon-{uuid.uuid4().hex}"
        command = [binary, "--headless", "--nologo", "--nodefault", "--norestore",
                   "-env:UserInstallation=" + (work / "profile").as_uri(),
                   f"--accept={pipe};urp;StarOffice.ComponentContext"]
        try:
            process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as error:
            raise RuntimeError("Cannot start LibreOffice Calc. Install it or set ENGINEER_SOFFICE to its executable.") from error
        document = desktop = None
        try:
            local = uno.getComponentContext()
            resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
            for _ in range(200):
                try:
                    remote = resolver.resolve(f"uno:{pipe};urp;StarOffice.ComponentContext")
                    break
                except NoConnectException:
                    if process.poll() is not None:
                        raise RuntimeError("LibreOffice Calc exited before its local connection was ready.")
                    time.sleep(0.05)
            else:
                raise RuntimeError("LibreOffice Calc did not open its local UNO pipe.")
            desktop = remote.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", remote)
            options = (property_value("Hidden", True),
                       property_value("ReadOnly", True),
                       property_value("MacroExecutionMode", uno.getConstantByName("com.sun.star.document.MacroExecMode.NEVER_EXECUTE")),
                       property_value("UpdateDocMode", uno.getConstantByName("com.sun.star.document.UpdateDocMode.NO_UPDATE")))
            document = desktop.loadComponentFromURL(source.as_uri(), "_blank", 0, options)
            if document is None:
                raise RuntimeError("LibreOffice Calc could not open the workbook copy.")
            document.calculateAll()
            document.storeToURL(output.as_uri(), (property_value("FilterName", "Calc MS Excel 2007 XML"),))
            return output.read_bytes()
        finally:
            try:
                if document:
                    document.dispose()
                if desktop:
                    desktop.terminate()
            finally:
                if process.poll() is None:
                    process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
