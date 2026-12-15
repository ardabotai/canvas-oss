"""Generate only a disposable XCTest project. No external packages or signing."""
import pathlib,json,sys
root=pathlib.Path(sys.argv[1]); root.mkdir(parents=True,exist_ok=True)
objects={}
def obj(name,body):
 ident=f'{len(objects)+1:024X}';objects[name]=(ident,body);return ident
def ref(name):return objects[name][0]
appfile=obj('appfile','isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = App.swift; sourceTree = "<group>";')
testfile=obj('testfile','isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = NativeTests.swift; sourceTree = "<group>";')
appproduct=obj('appproduct','isa = PBXFileReference; explicitFileType = wrapper.application; path = Harness.app; sourceTree = BUILT_PRODUCTS_DIR;')
testproduct=obj('testproduct','isa = PBXFileReference; explicitFileType = wrapper.cfbundle; path = NativeTests.xctest; sourceTree = BUILT_PRODUCTS_DIR;')
appbuild=obj('appbuild',f'isa = PBXBuildFile; fileRef = {appfile};');testbuild=obj('testbuild',f'isa = PBXBuildFile; fileRef = {testfile};')
appsources=obj('appsources',f'isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ({appbuild},); runOnlyForDeploymentPostprocessing = 0;')
testsources=obj('testsources',f'isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ({testbuild},); runOnlyForDeploymentPostprocessing = 0;')
common='SDKROOT = iphonesimulator; IPHONEOS_DEPLOYMENT_TARGET = 17.0; SWIFT_VERSION = 5.0; CODE_SIGNING_ALLOWED = NO; GENERATE_INFOPLIST_FILE = YES; TARGETED_DEVICE_FAMILY = "1,2";'
projcfg=obj('projcfg','isa = XCBuildConfiguration; name = Debug; buildSettings = {'+common+'};')
appcfg=obj('appcfg','isa = XCBuildConfiguration; name = Debug; buildSettings = {'+common+' PRODUCT_BUNDLE_IDENTIFIER = ai.ardabot.fixture.harness; PRODUCT_NAME = Harness;};')
testcfg=obj('testcfg','isa = XCBuildConfiguration; name = Debug; buildSettings = {'+common+' PRODUCT_BUNDLE_IDENTIFIER = ai.ardabot.fixture.nativetests; PRODUCT_NAME = NativeTests; TEST_TARGET_NAME = Harness;};')
def cfglist(n,c):return obj(n,f'isa = XCConfigurationList; buildConfigurations = ({c},); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug;')
projlist=cfglist('projlist',projcfg);applist=cfglist('applist',appcfg);testlist=cfglist('testlist',testcfg)
apptarget=obj('apptarget',f'isa = PBXNativeTarget; buildConfigurationList = {applist}; buildPhases = ({appsources},); buildRules = (); dependencies = (); name = Harness; productName = Harness; productReference = {appproduct}; productType = "com.apple.product-type.application";')
dep=obj('dependency',f'isa = PBXTargetDependency; target = {apptarget};')
testtarget=obj('testtarget',f'isa = PBXNativeTarget; buildConfigurationList = {testlist}; buildPhases = ({testsources},); buildRules = (); dependencies = ({dep},); name = NativeTests; productName = NativeTests; productReference = {testproduct}; productType = "com.apple.product-type.bundle.ui-testing";')
products=obj('products',f'isa = PBXGroup; children = ({appproduct},{testproduct},); name = Products; sourceTree = "<group>";')
group=obj('group',f'isa = PBXGroup; children = ({appfile},{testfile},{products},); sourceTree = "<group>";')
project=obj('project',f'isa = PBXProject; attributes = {{LastUpgradeCheck = 2700;}}; buildConfigurationList = {projlist}; compatibilityVersion = "Xcode 14.0"; developmentRegion = en; knownRegions = (en,Base); mainGroup = {group}; productRefGroup = {products}; projectDirPath = ""; projectRoot = ""; targets = ({apptarget},{testtarget},);')
p=root/'Harness.xcodeproj';(p/'xcshareddata/xcschemes').mkdir(parents=True,exist_ok=True)
(p/'project.pbxproj').write_text('// !$*UTF8*$!\n{archiveVersion = 1; classes = {}; objectVersion = 56; objects = {\n'+''.join(f'{i} = {{{body}}};\n' for i,body in objects.values())+'}; rootObject = '+project+';}')
(p/'xcshareddata/xcschemes/NativeTests.xcscheme').write_text(f'''<?xml version="1.0" encoding="UTF-8"?><Scheme LastUpgradeVersion="2700" version="1.3"><BuildAction parallelizeBuildables="NO" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="NO" buildForArchiving="NO" buildForAnalyzing="YES"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{testtarget}" BuildableName="NativeTests.xctest" BlueprintName="NativeTests" ReferencedContainer="container:Harness.xcodeproj"/></BuildActionEntry></BuildActionEntries></BuildAction><TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{testtarget}" BuildableName="NativeTests.xctest" BlueprintName="NativeTests" ReferencedContainer="container:Harness.xcodeproj"/></TestableReference></Testables></TestAction></Scheme>''')
(root/'App.swift').write_text('''import UIKit
@main class AppDelegate: UIResponder, UIApplicationDelegate {
var window: UIWindow?
func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
 window = UIWindow(frame: UIScreen.main.bounds); window?.rootViewController = UIViewController(); window?.makeKeyAndVisible()
 if let raw = ProcessInfo.processInfo.arguments.last, let url = URL(string: raw), raw.hasPrefix("http://127.0.0.1:") { DispatchQueue.main.asyncAfter(deadline: .now()+1) { UIApplication.shared.open(url) } }
 return true
}}
''')
